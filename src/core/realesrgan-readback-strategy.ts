import { RealEsrganBufferLease, type RealEsrganBufferPool } from '../shared/realesrgan-buffer-pool';
import {
  colorDiagStatsFromPlanar,
  colorDiagStatsFromRgba,
  formatColorDiag,
} from '../shared/realesrgan-color-diagnostic';
import {
  decideFrameContent,
  planCropGeometry,
  shouldHoldPresentedResult,
  stillframeGeometryKey,
} from '../shared/realesrgan-frame-decision';
import { planInferenceInput } from '../shared/realesrgan-inference-path';
import {
  cropPlanarRect,
  cropRgbaRect,
  LetterboxTracker,
  rectEquals,
  type ContentRect,
} from '../shared/realesrgan-letterbox';
import {
  copyMappedRange,
  unpackReadback,
  unpackReadbackToPlanarRgb,
  viewMappedRange,
  type ReadbackFormat,
} from '../shared/realesrgan-readback';
import { StillframeTracker } from '../shared/realesrgan-stillframe';
import { log } from '../utils/logger';
import type { PipelineGpuDevice } from './pipeline-types';
import type { RealEsrganFrameStrategy } from './realesrgan-frame-strategy';
import { NativeFrameCache } from './realesrgan-native-frame-cache';
import { STALE_SKIP_BEHIND } from './realesrgan-pipeline-helpers';
import type { RealEsrganPipelineOutput } from './realesrgan-pipeline-output';
import type { RealEsrganPipelineSession } from './realesrgan-pipeline-session';
import type { RealEsrganFrameResult, RealEsrganInferenceRunner } from './realesrgan-runner';
import { mapStagingBuffer } from './realesrgan-staging-map';
import type { RealEsrganStagingClaim } from './realesrgan-staging-slots';

export interface RealEsrganReadbackDownscale {
  texture: GPUTexture;
  pipeline: GPURenderPipeline;
  bindGroup: GPUBindGroup;
}

interface RealEsrganReadbackStrategyOptions {
  session: RealEsrganPipelineSession;
  queue: PipelineGpuDevice['queue'];
  inputTexture: GPUTexture;
  downscale: RealEsrganReadbackDownscale | null;
  output: RealEsrganPipelineOutput;
  pool: RealEsrganBufferPool;
  format: ReadbackFormat;
  bytesPerRow: number;
  byteLength: number;
  inferenceWidth: number;
  inferenceHeight: number;
  transportTargetWidth: number;
  transportTargetHeight: number;
}

type FrameInput =
  | { kind: 'rgba'; data: Uint8Array }
  | { kind: 'planar'; data: Float32Array };

interface CroppedInput {
  input: FrameInput;
  crop: ContentRect;
  cropActive: boolean;
  width: number;
  height: number;
  targetWidth: number;
  targetHeight: number;
}

class FrameDrain {
  public stage = 'enter';
  public recorded = true;
  public readbackMs = 0;
  public inferMs = 0;
  public composeMs = 0;
  public usedRunner = false;
  public servedNative = false;
  public readonly buffers: RealEsrganBufferLease;

  constructor(
    public readonly claim: RealEsrganStagingClaim,
    public readonly frame: number,
    pool: RealEsrganBufferPool,
  ) {
    this.buffers = new RealEsrganBufferLease(pool);
  }
}

export class RealEsrganReadbackStrategy implements RealEsrganFrameStrategy {
  private readonly downscaleView: GPUTextureView | undefined;
  private readonly cropTracker = new LetterboxTracker();
  private readonly stillTracker = new StillframeTracker();
  private readonly nativeCache = new NativeFrameCache();
  private presentedNative: { result: WeakRef<RealEsrganFrameResult>; crop: ContentRect } | null = null;
  private inputColorsLogged = false;
  private outputColorsLogged = false;

  constructor(private readonly options: RealEsrganReadbackStrategyOptions) {
    this.downscaleView = options.downscale?.texture.createView();
  }

  public encode(encoder: GPUCommandEncoder, staging: GPUBuffer): void {
    const { downscale, inputTexture, bytesPerRow, inferenceWidth, inferenceHeight } = this.options;
    if (downscale && this.downscaleView) {
      const pass = encoder.beginRenderPass({
        colorAttachments: [{ view: this.downscaleView, loadOp: 'clear', storeOp: 'store' }],
      });
      pass.setPipeline(downscale.pipeline);
      pass.setBindGroup(0, downscale.bindGroup);
      pass.draw(6);
      pass.end();
    }
    encoder.copyTextureToBuffer(
      { texture: downscale?.texture ?? inputTexture },
      { buffer: staging, bytesPerRow },
      [inferenceWidth, inferenceHeight, 1],
    );
  }

  public async process(
    claim: RealEsrganStagingClaim,
    frame: number,
    prime: Promise<boolean> | null,
  ): Promise<void> {
    const { session, pool } = this.options;
    if (this.skipStale(frame) || !session.runner) return;
    const drain = new FrameDrain(claim, frame, pool);
    try {
      await this.drain(drain, prime);
    } catch (error) {
      session.handleInferenceError(error, drain.stage);
    } finally {
      drain.buffers.release();
      if (drain.recorded) {
        session.phases.record({
          readbackMs: drain.readbackMs,
          inferMs: drain.inferMs,
          composeMs: drain.composeMs,
          usedRunner: drain.usedRunner,
          servedNative: drain.servedNative,
          composedOnGpu: false,
        });
      }
    }
  }

  public destroy(): void {
    this.nativeCache.clear();
    this.options.downscale?.texture.destroy();
  }

  private async drain(drain: FrameDrain, prime: Promise<boolean> | null): Promise<void> {
    const { session } = this.options;
    const input = await this.readInput(drain);
    if (!input) return;
    drain.stage = 'crop';
    const cropped = this.cropInput(drain, input);
    drain.stage = 'still';
    if (this.holdsStillframe(cropped)) {
      drain.recorded = false;
      return;
    }
    drain.stage = 'prime';
    if (input.kind === 'planar') await this.primeFromCpu(input.data, prime);
    if (this.skipStale(drain.frame)) {
      drain.recorded = false;
      return;
    }
    const runner = session.runner;
    if (!runner) return;
    drain.stage = 'infer';
    drain.usedRunner = true;
    const inferStart = performance.now();
    const result = await this.infer(runner, cropped);
    drain.inferMs = performance.now() - inferStart;
    if (session.destroyed || session.runner !== runner) {
      this.nativeCache.clear();
      return;
    }
    drain.stage = 'present';
    this.present(drain, cropped, result);
  }

  private skipStale(frame: number): boolean {
    const { session } = this.options;
    if (!session.firstResultLanded || session.destroyed
      || !session.frameJobs.shouldStaleSkip(frame, STALE_SKIP_BEHIND)) return false;
    session.frameJobs.noteStaleSkipped();
    return true;
  }

  private async readInput(drain: FrameDrain): Promise<FrameInput | null> {
    const { session, queue, byteLength, inferenceWidth, inferenceHeight } = this.options;
    const { buffer } = drain.claim;
    const start = performance.now();
    const pixels = inferenceWidth * inferenceHeight;
    const plan = planInferenceInput({
      hasRunner: session.runner !== null,
      rgbaCapable: typeof session.runner?.runFrameRgba === 'function',
    });
    const target = drain.buffers.acquire(plan === 'tight-rgba' ? 4 * pixels : 12 * pixels);
    try {
      drain.stage = 'map';
      await mapStagingBuffer(buffer, queue);
      if (session.destroyed || !session.runner) return null;
      if (this.skipStale(drain.frame)
        || (session.runner.kind === 'native' && !session.frameJobs.beginInference(drain.frame))) {
        drain.recorded = false;
        return null;
      }
      drain.stage = 'unpack';
      const input = this.unpack(plan, buffer.getMappedRange(), target, byteLength);
      drain.readbackMs = performance.now() - start;
      return input;
    } finally {
      try { buffer.unmap(); } catch { void 0; }
    }
  }

  private unpack(
    plan: ReturnType<typeof planInferenceInput>,
    range: ArrayBuffer,
    target: ArrayBuffer,
    byteLength: number,
  ): FrameInput {
    const { format, inferenceWidth, inferenceHeight } = this.options;
    if (plan === 'planar') {
      const data = new Float32Array(target);
      unpackReadbackToPlanarRgb(viewMappedRange(range, byteLength), inferenceWidth, inferenceHeight, format, data);
      return { kind: 'planar', data };
    }
    const data = new Uint8Array(target);
    if (byteLength === data.byteLength) {
      copyMappedRange(range, data);
      return { kind: 'rgba', data };
    }
    return {
      kind: 'rgba',
      data: unpackReadback(viewMappedRange(range, byteLength), inferenceWidth, inferenceHeight, format, data),
    };
  }

  private cropInput(drain: FrameDrain, input: FrameInput): CroppedInput {
    const {
      inferenceWidth, inferenceHeight, transportTargetWidth, transportTargetHeight,
    } = this.options;
    const { crop, cropActive } = decideFrameContent({
      width: inferenceWidth,
      height: inferenceHeight,
      tightRgba: input.kind === 'rgba' ? input.data : null,
      planar: input.kind === 'planar' ? input.data : null,
      cropTracker: this.cropTracker,
      transportTargetWidth,
      transportTargetHeight,
    });
    const geometry = planCropGeometry(
      crop, inferenceWidth, inferenceHeight, transportTargetWidth, transportTargetHeight,
    );
    const width = geometry.inferWidth;
    const height = geometry.inferHeight;
    let content = input;
    if (cropActive && input.kind === 'rgba') {
      content = {
        kind: 'rgba',
        data: cropRgbaRect(input.data, inferenceWidth, inferenceHeight, crop,
          bytes => new Uint8Array(drain.buffers.acquire(bytes))),
      };
    } else if (cropActive && input.kind === 'planar') {
      const target = new Float32Array(drain.buffers.acquire(width * height * 12));
      content = {
        kind: 'planar', data: cropPlanarRect(input.data, inferenceWidth, inferenceHeight, crop, target),
      };
    }
    return {
      input: content,
      crop,
      cropActive,
      width,
      height,
      targetWidth: geometry.targetWidth,
      targetHeight: geometry.targetHeight,
    };
  }

  private holdsStillframe({ input, width, height, crop }: CroppedInput): boolean {
    return input.kind === 'planar' && shouldHoldPresentedResult({
      stillTracker: this.stillTracker,
      hashBytes: new Uint8Array(input.data.buffer),
      geometryKey: stillframeGeometryKey(width, height, crop),
      firstResultLanded: this.options.session.firstResultLanded,
    });
  }

  private async primeFromCpu(planar: Float32Array, prime: Promise<boolean> | null): Promise<void> {
    const { session, output, inferenceWidth, inferenceHeight } = this.options;
    this.logInputColors(planar);
    if (!prime || await prime || session.firstResultLanded || session.destroyed) return;
    try {
      output.stretchNearestNeighbor(planar, inferenceWidth, inferenceHeight);
    } catch (error) {
      log.warn('[RealESRGAN] CPU prime fallback failed', error);
    }
  }

  private async infer(
    runner: RealEsrganInferenceRunner,
    { input, width, height, targetWidth, targetHeight }: CroppedInput,
  ): Promise<RealEsrganFrameResult> {
    const { session } = this.options;
    const result = input.kind === 'rgba'
      ? await this.nativeCache.run(input.data, width, height, targetWidth, targetHeight,
        () => session.guard(() => runner.runFrameRgba!(width, height, input.data, targetWidth, targetHeight)))
      : await session.guard(() => runner.runFrame(width, height, input.data, targetWidth, targetHeight));
    const targeted = targetWidth > 0 && targetHeight > 0;
    const expectedWidth = targeted ? targetWidth : width * 4;
    const expectedHeight = targeted ? targetHeight : height * 4;
    const expectedBytes = expectedWidth * expectedHeight * 4;
    if ((!result.patch && result.data.length !== expectedBytes)
      || result.width !== expectedWidth || result.height !== expectedHeight) {
      throw new Error(`RealESRGAN runner returned ${result.width}x${result.height} `
        + `(${result.patch ? result.patch.data.length : result.data.length} bytes); expected ${expectedWidth}x${expectedHeight} (${expectedBytes}).`);
    }
    return result;
  }

  private present(drain: FrameDrain, cropped: CroppedInput, result: RealEsrganFrameResult): void {
    const { session, output } = this.options;
    const { crop, cropActive, targetWidth, targetHeight } = cropped;
    const start = performance.now();
    const patch = result.patch;
    if (patch) delete result.patch;
    if (session.frameJobs.claimPresentation(drain.frame)) {
      const previous = this.presentedNative && rectEquals(this.presentedNative.crop, crop)
        ? this.presentedNative.result.deref() : undefined;
      if (previous === result) {
        drain.recorded = false;
        return;
      }
      const update = previous && patch?.base.deref() === previous ? patch : undefined;
      this.presentedNative = null;
      if (cropActive) {
        const written = output.presentCroppedResult(
          result.data, result.width, result.height, crop, targetWidth, targetHeight, update,
        );
        if (!written) return;
      } else if (update) {
        output.writeRgbaPatch(update);
      } else {
        output.writeRgbaResult(result.data, result.width, result.height);
      }
      drain.servedNative = cropped.input.kind === 'rgba';
      if (drain.servedNative || session.runner?.kind === 'native') {
        this.presentedNative = { result: new WeakRef(result), crop };
      }
      session.firstResultLanded = true;
    } else {
      session.frameJobs.notePresentedDropped();
    }
    drain.composeMs = performance.now() - start;
    this.logOutputColors(result);
  }

  private logInputColors(planar: Float32Array): void {
    if (this.inputColorsLogged || this.options.session.destroyed) return;
    this.inputColorsLogged = true;
    const { inferenceWidth, inferenceHeight } = this.options;
    try {
      log.info(formatColorDiag('in', inferenceWidth, inferenceHeight,
        colorDiagStatsFromPlanar(planar, inferenceWidth, inferenceHeight)));
    } catch (error) {
      log.warn('[RealESRGAN] colordiag input failed', error);
    }
  }

  private logOutputColors(result: RealEsrganFrameResult): void {
    if (!this.inputColorsLogged || this.outputColorsLogged) return;
    this.outputColorsLogged = true;
    try {
      log.info(formatColorDiag('out', result.width, result.height,
        colorDiagStatsFromRgba(result.data, result.width, result.height)));
    } catch (error) {
      log.warn('[RealESRGAN] colordiag output failed', error);
    }
  }
}
