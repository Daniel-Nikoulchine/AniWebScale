import { NativeFrameCache } from './realesrgan-native-frame-cache';
import { RealEsrganTextureFrame } from './realesrgan-texture-frame';
import type { RealEsrganPhaseStats, RealEsrganPrecision } from '../types';
import { RealEsrganBufferPool } from '../shared/realesrgan-buffer-pool';
import { RealEsrganFrameScheduler } from '../shared/realesrgan-pacing';
import {
  copyMappedRange,
  unpackReadback,
  unpackReadbackToPlanarRgb,
  viewMappedRange,
  type ReadbackFormat,
} from '../shared/realesrgan-readback';
import type { TiledInferenceResult } from '../shared/realesrgan-tensor';
import {
  cropPlanarRect,
  fullContentRect,
  cropRgbaRect,
  LetterboxTracker,
  rectEquals,
  type ContentRect,
} from '../shared/realesrgan-letterbox';
import { StillframeTracker } from '../shared/realesrgan-stillframe';
import {
  decideFrameContent,
  planCropGeometry,
  shouldHoldPresentedResult,
  stillframeGeometryKey,
} from '../shared/realesrgan-frame-decision';
import { planInferenceInput, selectRunnerPath } from '../shared/realesrgan-inference-path';
import {
  colorDiagStatsFromPlanar,
  colorDiagStatsFromRgba,
  formatColorDiag,
} from '../shared/realesrgan-color-diagnostic';
import {
  formatRealEsrganError,
  REALESRGAN_ERROR_CODES,
  withRealEsrganCode,
} from '../shared/realesrgan-error-codes';
import type { RealEsrganStagingSlots, RealEsrganStagingClaim } from './realesrgan-staging-slots';
import type { RealEsrganInferenceRunner, RealEsrganFrameResult } from './realesrgan-runner';
import type { RealEsrganModelAssets } from './realesrgan-model-assets';
import { RealEsrganFrameJobRunner } from './realesrgan-frame-job';
import { RealEsrganRunnerGuard } from './realesrgan-runner-guard';
import type { Anime4KPipeline, PipelineConstructor, PipelineGpuDevice } from './pipeline-types';
import { log } from '../utils/logger';

import {
  FATAL_INFERENCE_FAILURES,
  MAP_ASYNC_TIMEOUT_MS,
  POOL_MAX_TOTAL_BYTES,
  STALE_SKIP_BEHIND,
  errorStack,
  runnerSupportsTargetDownscale,
  type PipelineDescriptor,
  type RealEsrganRunnerBinding,
} from './realesrgan-pipeline-helpers';
import { errorMessage } from '../shared/error-message';
import type { RealEsrganPipelineOutput } from './realesrgan-pipeline-output';
import { createRealEsrganPipelineSetup } from './realesrgan-pipeline-setup';

export type { RealEsrganRunnerBinding };

const READBACK_PROGRESS_CHECK_MS = 1;

async function mapStagingBuffer(buffer: GPUBuffer, queue: PipelineGpuDevice['queue']): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const progressCheck = setTimeout(() => {
    void queue.onSubmittedWorkDone().catch(() => undefined);
  }, READBACK_PROGRESS_CHECK_MS);
  try {
    await Promise.race([
      buffer.mapAsync(GPUMapMode.READ),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(withRealEsrganCode(
            new Error(`RealESRGAN readback map timed out after ${MAP_ASYNC_TIMEOUT_MS}ms`),
            REALESRGAN_ERROR_CODES.PIPELINE_INFER_RETRY,
          ));
          buffer.unmap();
        }, MAP_ASYNC_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(progressCheck);
    clearTimeout(timer);
  }
}

export function createRealEsrganPipelineClass(
  binding: RealEsrganRunnerBinding | null = null,
): PipelineConstructor {
  interface DrainOutcome {
    t1: number;
    tKernel: number;
    tCompose: number;
    composeUsedGpu: boolean;
    inferUsedRunner: boolean;
    servedNative: boolean;
    heldPresented: boolean;
    stage: string;
  }

  return class RealEsrganPipeline implements Anime4KPipeline {
    private readonly device: PipelineGpuDevice;
    private readonly inputTexture: GPUTexture;
    private readonly outputTexture: GPUTexture;
    private readonly stagingSlots: RealEsrganStagingSlots;
    private readonly stagingBufferCount = 8;
    private readonly textureFrame: RealEsrganTextureFrame | null;
    private readonly readbackFormat: ReadbackFormat;
    private readonly readbackBytesPerRow: number;
    private readonly readbackByteLength: number;
    private readonly frameJobs = new RealEsrganFrameJobRunner<RealEsrganStagingClaim, void>(
      new RealEsrganFrameScheduler(),
    );
    private onRunnerDead: ((runner: RealEsrganInferenceRunner) => unknown) | null = null;
    private readonly pool = new RealEsrganBufferPool(2, POOL_MAX_TOTAL_BYTES);
    private readonly inputWidth: number;
    private readonly inputHeight: number;
    private readonly inferenceWidth: number;
    private readonly inferenceHeight: number;
    private readonly outputWidth: number;
    private readonly outputHeight: number;
    private readonly transportTargetWidth: number;
    private readonly transportTargetHeight: number;
    private readonly downscaleTexture: GPUTexture | null = null;
    private readonly downscalePipeline: GPURenderPipeline | null = null;
    private readonly primePipeline: GPURenderPipeline;
    private readonly inputBindGroup: GPUBindGroup;
    private readonly output: RealEsrganPipelineOutput;
    private pendingPrime: Promise<boolean> | null = null;
    private readonly downscaleView: GPUTextureView | undefined;
    private readonly primeView: GPUTextureView;
    private colorDiagDone = false;
    private colorDiagOutputDone = false;
    private firstResultLanded = false;
    private packedFrame = 0;
    private textureCompletion = Promise.resolve();
    private runner: RealEsrganInferenceRunner | null;
    private readonly modelAssets: RealEsrganModelAssets | null;
    private readonly runnerGuard = new RealEsrganRunnerGuard({
      onTimeout: (attempt, max, error) => {
        log.warn(formatRealEsrganError(REALESRGAN_ERROR_CODES.WORKER_TIMEOUT,
          `runner inference timed out (${attempt}/${max}); retrying runner next frame`),
          error,
        );
      },
      onRunnerDead: async error => {
        if (this.destroyed) {
          this.runner = null;
          return;
        }
        log.warn(formatRealEsrganError(REALESRGAN_ERROR_CODES.WORKER_FAILED,
          'runner inference failed; disabling runner for this pipeline'), error);
        const dead = this.runner;
        this.runner = null;
        if (dead) await this.onRunnerDead?.(dead);
      },
    });
    private frameCounter = 0;
    private inferenceErrors = 0;
    private readonly cropTracker = new LetterboxTracker();
    private skippedNoSlot = 0;
    private skippedBusy = 0;
    private skippedQueue = 0;
    private skipLogAt = 0;
    private readonly stillTracker = new StillframeTracker();
    private readonly nativeCache = new NativeFrameCache();
    private presentedNative: { result: WeakRef<RealEsrganFrameResult>; crop: ContentRect } | null = null;
    private destroyed = false;
    private phaseAccumulator: {
      n: number;
      c: number; r: number; k: number;
      g: number; m: number;
      runnerCount: number;
      nativeCount: number;
      gpuComposeCount: number;
    } | null = null;
    private readonly onDeviceContextLost: (() => void) | null;
    private contextLostReported = false;
    private readonly onFatalInferenceFailure: (() => void) | null;
    private fatalReported = false;

    constructor({ device, inputTexture, params, targetDimensions, onDeviceContextLost, onFatalInferenceFailure }: PipelineDescriptor) {
      this.device = device;
      this.inputTexture = inputTexture;
      this.onDeviceContextLost = onDeviceContextLost ?? null;
      this.onFatalInferenceFailure = onFatalInferenceFailure ?? null;
      const setup = createRealEsrganPipelineSetup({
        supportsTextureInference: !!binding?.runner.runTexture,
        maxTextureInferencePixels: binding?.runner.maxTexturePixels,
        device,
        inputTexture,
        params,
        targetDimensions,
        supportsTargetDownscale: runnerSupportsTargetDownscale(binding?.runner),
        stagingBufferCount: binding?.runner.kind === 'native'
          ? Math.min(this.stagingBufferCount, binding.runner.maxInFlight ?? 1)
          : this.stagingBufferCount,
        pool: this.pool,
        onPresentedDropped: () => this.frameJobs.notePresentedDropped(),
      });
      this.inputWidth = setup.inputWidth;
      this.inputHeight = setup.inputHeight;
      this.readbackFormat = setup.readbackFormat;
      this.inferenceWidth = setup.inferenceWidth;
      this.inferenceHeight = setup.inferenceHeight;
      this.outputWidth = setup.outputWidth;
      this.outputHeight = setup.outputHeight;
      this.transportTargetWidth = setup.transportTargetWidth;
      this.transportTargetHeight = setup.transportTargetHeight;
      this.downscaleTexture = setup.downscaleTexture;
      this.downscalePipeline = setup.downscalePipeline;
      this.readbackBytesPerRow = setup.readbackBytesPerRow;
      this.readbackByteLength = setup.readbackByteLength;
      this.stagingSlots = setup.stagingSlots;
      this.outputTexture = setup.outputTexture;
      this.primeView = this.outputTexture.createView();
      this.downscaleView = this.downscaleTexture?.createView();
      this.primePipeline = setup.primePipeline;
      this.inputBindGroup = setup.inputBindGroup;
      this.output = setup.output;
      this.textureFrame = setup.textureInference
        ? new RealEsrganTextureFrame(
          device, inputTexture, binding?.runner.supportsDenseQueue, this.inferenceWidth, this.inferenceHeight,
        )
        : null;
      this.runner = binding?.runner ?? null;
      this.modelAssets = binding?.modelAssets ?? null;
      this.onRunnerDead = binding?.onRunnerDead ?? null;
      const maxFrameDim = this.runner?.maxFrameDim;
      if (maxFrameDim !== undefined
        && (this.inferenceWidth > maxFrameDim || this.inferenceHeight > maxFrameDim)) {
        log.warn(`[RealESRGAN] inference ${this.inferenceWidth}x${this.inferenceHeight} exceeds the runner limit ${maxFrameDim}; this video runs without a runner.`);
        this.runner = null;
      }
      if (this.runner) {
        this.runner.onFramePath = path => {
          log.info('[RealESRGAN] runner composition path:', path);
        };
        const kind = this.runner.kind ?? 'worker';
        log.info(`[RealESRGAN] pipeline runner=${kind} depth=${this.inferenceDepth()} `
          + `infer=${this.inferenceWidth}x${this.inferenceHeight}`);
      }
    }

    public pass(encoder: GPUCommandEncoder): void {
      if (this.destroyed) return;
      this.frameCounter += 1;
      const frame = this.frameCounter;
      const leaked = this.stagingSlots.releasePending();
      if (leaked) {
        this.textureFrame?.markPresented(null);
        this.frameJobs.noteSkipped(leaked.frame);
        this.noteSkip('queue');
      }
      if (!this.frameJobs.canProcess(frame, this.inferenceDepth())) {
        this.frameJobs.noteSkipped(frame);
        this.noteSkip('busy');
        return;
      }
      const claim = this.stagingSlots.claim();
      if (!claim) {
        this.frameJobs.noteSkipped(frame);
        this.noteSkip('slot');
        return;
      }
      try {
        this.pendingPrime = this.firstResultLanded ? null : this.primeOutputTexture(encoder, frame);
        this.encodeReadbackCopy(encoder, claim, frame);
      } catch (error) {
        this.textureFrame?.markPresented(null);
        this.stagingSlots.release(claim);
        this.frameJobs.noteSkipped(frame);
        this.noteSkip('queue');
        throw error;
      }
    }

    private encodeReadbackCopy(encoder: GPUCommandEncoder, claim: RealEsrganStagingClaim, frame: number): void {
      const stagingBuffer = claim.buffer;
      let readbackSource = this.inputTexture;
      if (this.downscaleTexture && this.downscaleView && this.downscalePipeline) {
        const renderPass = encoder.beginRenderPass({
          colorAttachments: [{
            view: this.downscaleView,
            loadOp: 'clear',
            storeOp: 'store',
          }],
        });
        renderPass.setPipeline(this.downscalePipeline);
        renderPass.setBindGroup(0, this.inputBindGroup);
        renderPass.draw(6);
        renderPass.end();
        readbackSource = this.downscaleTexture;
      }
      if (this.textureFrame) {
        if (this.textureFrame.encode(encoder, stagingBuffer)) this.packedFrame = frame;
      } else {
        encoder.copyTextureToBuffer(
          { texture: readbackSource },
          { buffer: stagingBuffer, bytesPerRow: this.readbackBytesPerRow },
          [this.inferenceWidth, this.inferenceHeight, 1],
        );
      }
      this.stagingSlots.markPending(claim, frame);
    }

    public afterSubmit(): void {
      const pending = this.stagingSlots.takePending();
      if (!pending) return;
      const { claim, frame } = pending;
      if (this.destroyed) {
        this.stagingSlots.release(claim);
        return;
      }
      const texture = this.textureFrame;
      const prime = this.pendingPrime;
      this.pendingPrime = null;
      const submitted = this.frameJobs.submitStagingFrame(
        frame, claim, released => { this.stagingSlots.release(released); }, this.inferenceDepth(),
        slot => texture ? this.submitTextureFrame(texture, slot, frame) : this.drainFrame(slot, frame, prime),
      );
      if (!submitted) {
        texture?.markPresented(null);
        this.noteSkip('busy');
      }
    }

    private async primeOutputTexture(encoder: GPUCommandEncoder, frameCounter: number): Promise<boolean> {
      try {
        if (frameCounter <= 2) {
          log.info('[RealESRGAN] priming output', this.outputTexture.width, 'x', this.outputTexture.height,
            'from', this.inputWidth, 'x', this.inputHeight, 'fmt', this.outputTexture.format);
        }
        this.device.pushErrorScope('validation');
        let encoded = false;
        try {
          const renderPass = encoder.beginRenderPass({
            colorAttachments: [{
              view: this.primeView,
              loadOp: 'clear',
              clearValue: { r: 0, g: 0, b: 0, a: 1 },
              storeOp: 'store',
            }],
          });
          renderPass.setPipeline(this.primePipeline);
          renderPass.setBindGroup(0, this.inputBindGroup);
          renderPass.draw(6);
          renderPass.end();
          encoded = true;
        } finally {
          const error = await this.device.popErrorScope();
          if (error) {
            log.warn('[RealESRGAN] prime validation error:', error.message);
            encoded = false;
          }
        }
        return encoded;
      } catch (error) {
        log.warn('[RealESRGAN] output texture priming failed; first frames may be black', error);
        return false;
      }
    }

    private async runWorkerInference(
      modelUrl: string,
      modelUrlFp16: string | null,
      inputRgb: Float32Array,
      width: number,
      height: number,
      targetWidth: number,
      targetHeight: number,
    ): Promise<RealEsrganFrameResult> {
      const runner = this.runner;
      if (!runner) {
        throw new Error('RealESRGAN runner binding is unavailable.');
      }
      return this.runnerGuard.guard(() => runner.runFrame(
        modelUrl, modelUrlFp16, width, height, inputRgb,
        targetWidth, targetHeight,
      ));
    }

    private async runWorkerRgbaFrame(
      modelUrl: string,
      modelUrlFp16: string | null,
      rgba: Uint8Array,
      width: number,
      height: number,
      targetWidth: number,
      targetHeight: number,
    ): Promise<RealEsrganFrameResult> {
      const runner = this.runner;
      if (!runner || typeof runner.runFrameRgbaInput !== 'function') {
        throw new Error('RealESRGAN worker RGBA runner binding is unavailable.');
      }
      return this.runnerGuard.guard(() => runner.runFrameRgbaInput!(
        modelUrl, modelUrlFp16, width, height, rgba, targetWidth, targetHeight,
      ));
    }

    private async runNativeRgbaFrame(
      modelUrl: string,
      rgba: Uint8Array,
      width: number,
      height: number,
      targetWidth: number,
      targetHeight: number,
    ): Promise<RealEsrganFrameResult> {
      const runner = this.runner;
      if (!runner || typeof runner.runFrameRgba !== 'function') {
        throw new Error('RealESRGAN RGBA runner binding is unavailable.');
      }
      return this.nativeCache.run(rgba, width, height, targetWidth, targetHeight,
        () => this.runnerGuard.guard(() => runner.runFrameRgba!(
          modelUrl, width, height, rgba, targetWidth, targetHeight,
        )),
      );
    }

    private submitTextureFrame(
      texture: RealEsrganTextureFrame,
      claim: RealEsrganStagingClaim,
      frame: number,
    ): Promise<void> {
      return new Promise<void>((release, reject) => {
        this.textureCompletion = this.drainTextureFrame(
          texture, claim, frame, this.textureCompletion, this.firstResultLanded ? release : undefined,
        );
        void this.textureCompletion.then(release, reject);
      });
    }

    private async drainTextureFrame(
      texture: RealEsrganTextureFrame,
      claim: RealEsrganStagingClaim,
      frame: number,
      previous: Promise<void>,
      onSubmitted?: () => void,
    ): Promise<void> {
      const runner = this.runner;
      if (!runner?.runTexture) return;
      const start = performance.now();
      let stage = 'scan';
      try {
        const packed = this.packedFrame === frame;
        let plan;
        if (packed) {
          const crop = fullContentRect(this.inferenceWidth, this.inferenceHeight);
          plan = { crop, changed: crop };
        } else {
          await mapStagingBuffer(claim.buffer, this.device.queue);
          const bytes = new Uint8Array(RealEsrganTextureFrame.readbackBytes);
          try {
            if (this.destroyed) return;
            copyMappedRange(claim.buffer.getMappedRange(), bytes);
          } finally {
            claim.buffer.unmap();
          }
          await previous;
          if (this.destroyed || this.runner !== runner) return;
          plan = texture.plan(new Uint32Array(bytes.buffer));
        }
        if (!plan) return;
        const { crop, changed } = plan;
        stage = 'infer';
        const inferStart = performance.now();
        const release = packed && onSubmitted ? () => { void previous.then(onSubmitted); } : onSubmitted;
        await this.runnerGuard.guard(() => runner.runTexture!(texture.pixels, this.outputTexture, crop, changed, release));
        if (this.destroyed) return;
        texture.markPresented(crop);
        this.frameJobs.claimPresentation(frame);
        this.firstResultLanded = true;
        this.recordPhaseSample(inferStart - start, 0, performance.now() - inferStart, 0, true, true, false);
      } catch (error) {
        await previous;
        texture.markPresented(null);
        this.handleInferenceError(error, stage);
      }
    }

    private async drainFrame(claim: RealEsrganStagingClaim, frame: number, prime: Promise<boolean> | null): Promise<void> {
      if (this.firstResultLanded && !this.destroyed
          && this.frameJobs.shouldStaleSkip(frame, STALE_SKIP_BEHIND)) {
        this.frameJobs.noteStaleSkipped();
        return;
      }
      const pixels = this.inferenceWidth * this.inferenceHeight;
      const workerRgba = this.runner?.kind === 'worker'
        && typeof this.runner.runFrameRgbaInput === 'function';
      const inputPlan = planInferenceInput({
        hasRunner: this.runner !== null,
        hasModelUrl: this.modelAssets !== null,
        rgbaCapable: typeof this.runner?.runFrameRgba === 'function',
        workerRgba,
        primed: this.firstResultLanded,
      });
      const useFastRgba = inputPlan === 'tight-rgba' || inputPlan === 'worker-rgba';
      let readbackBytes: ArrayBuffer | null = null;
      let inputRgbBuffer: ArrayBuffer | null = null;
      let tightRgbaBuffer: ArrayBuffer | null = null;
      let cropPlanarBuffer: ArrayBuffer | null = null;
      let cropRgbaBuffer: ArrayBuffer | null = null;
      let tCopy = 0, tUnpack = 0;
      let staleSkipped = false;
      let t1 = performance.now();
      const outcome = {
        t1,
        tKernel: 0,
        tCompose: 0,
        composeUsedGpu: false,
        inferUsedRunner: false,
        servedNative: false,
        heldPresented: false,
        stage: 'enter',
      };
      try {
        const acquired = await this.acquireReadback(outcome, claim, pixels, useFastRgba);
        readbackBytes = acquired.readbackBytes;
        inputRgbBuffer = acquired.inputRgbBuffer;
        tightRgbaBuffer = acquired.tightRgbaBuffer;
        if (!acquired.mapped) return;
        let unpacked: { inputRgb: Float32Array | null; tightRgba: Uint8Array | null };
        try {
          if (this.firstResultLanded && !this.destroyed
              && this.frameJobs.shouldStaleSkip(frame, STALE_SKIP_BEHIND)) {
            this.frameJobs.noteStaleSkipped();
            staleSkipped = true;
            return;
          }
          if (this.runner?.kind === 'native' && !this.frameJobs.beginInference(frame)) {
            staleSkipped = true;
            return;
          }
          tCopy = performance.now() - t1;
          t1 = performance.now();

          outcome.stage = 'unpack';
          unpacked = this.unpackReadbackInput(
            acquired.mapped, acquired.tightDirect, useFastRgba, inputRgbBuffer, tightRgbaBuffer,
          );
          tUnpack = performance.now() - t1;
        } finally {
          acquired.unmap?.();
        }
        const { inputRgb, tightRgba } = unpacked;

        outcome.stage = 'crop';
        const cropped = this.cropInferInput(inputRgb, tightRgba);
        cropPlanarBuffer = cropped.cropPlanarBuffer;
        cropRgbaBuffer = cropped.cropRgbaBuffer;
        const { crop, cropActive, inferW, inferH, targetW, targetH, inferPlanar, inferRgba } = cropped;

        outcome.stage = 'still';
        const hashBytes = inferRgba ?? (inferPlanar ? new Uint8Array(inferPlanar.buffer) : null);
        if (!hashBytes) throw new Error('RealESRGAN drain has no hashable inference input.');
        if (inputPlan !== 'tight-rgba' && shouldHoldPresentedResult({
          stillTracker: this.stillTracker,
          hashBytes,
          geometryKey: stillframeGeometryKey(inferW, inferH, crop),
          firstResultLanded: this.firstResultLanded,
        })) {
          outcome.heldPresented = true;
          return;
        }
        outcome.stage = 'diag-prime';
        if (inputRgb) this.logInputColorDiag(inputRgb);
        if (inputRgb && prime && !await prime && !this.firstResultLanded && !this.destroyed) {
          try {
            this.stretchNearestNeighbor(inputRgb, this.inferenceWidth, this.inferenceHeight);
          } catch (e) {
            log.warn('[RealESRGAN] CPU prime fallback failed', e);
          }
        }
        if (this.firstResultLanded && !this.destroyed
            && this.frameJobs.shouldStaleSkip(frame, STALE_SKIP_BEHIND)) {
          this.frameJobs.noteStaleSkipped();
          staleSkipped = true;
          return;
        }
        t1 = performance.now();
        outcome.t1 = t1;

        outcome.stage = 'infer';
        const runnerPath = selectRunnerPath({
          runner: this.runner,
          modelUrl: this.modelAssets?.dynamicUrl ?? null,
          rgba: inferRgba,
          planar: inferPlanar,
          workerRgba,
        });
        if (runnerPath.kind === 'runner-rgba' || runnerPath.kind === 'worker-rgba' || runnerPath.kind === 'runner-planar') {
          await this.drainRunnerFrame(outcome, runnerPath, frame, inferW, inferH, targetW, targetH, crop, cropActive);
        }
      } catch (error) {
        this.handleInferenceError(error, outcome.stage);
      } finally {
        if (readbackBytes) this.pool.release(readbackBytes);
        if (inputRgbBuffer) this.pool.release(inputRgbBuffer);
        if (tightRgbaBuffer) this.pool.release(tightRgbaBuffer);
        if (cropPlanarBuffer) this.pool.release(cropPlanarBuffer);
        if (cropRgbaBuffer) this.pool.release(cropRgbaBuffer);
        if (!outcome.heldPresented && !staleSkipped) {
          this.recordPhaseSample(tCopy, tUnpack, outcome.tKernel, outcome.tCompose, outcome.composeUsedGpu, outcome.inferUsedRunner, outcome.servedNative);
        }
      }
    }

    private unpackReadbackInput(
      mapped: Uint8Array,
      tightDirect: boolean,
      useFastRgba: boolean,
      inputRgbBuffer: ArrayBuffer | null,
      tightRgbaBuffer: ArrayBuffer | null,
    ): { inputRgb: Float32Array | null; tightRgba: Uint8Array | null } {
      if (tightDirect) {
        return { inputRgb: null, tightRgba: mapped };
      }
      if (useFastRgba && tightRgbaBuffer) {
        return {
          inputRgb: null,
          tightRgba: unpackReadback(mapped, this.inferenceWidth, this.inferenceHeight, this.readbackFormat, new Uint8Array(tightRgbaBuffer)),
        };
      }
      if (inputRgbBuffer) {
        const inputRgb = new Float32Array(inputRgbBuffer);
        unpackReadbackToPlanarRgb(mapped, this.inferenceWidth, this.inferenceHeight, this.readbackFormat, inputRgb);
        return { inputRgb, tightRgba: null };
      }
      throw new Error('RealESRGAN drain has no input buffer for the active path.');
    }

    private cropInferInput(inputRgb: Float32Array | null, tightRgba: Uint8Array | null) {
      const fullW = this.inferenceWidth;
      const fullH = this.inferenceHeight;
      const { crop, cropActive } = decideFrameContent({
        width: fullW,
        height: fullH,
        tightRgba,
        planar: inputRgb,
        cropTracker: this.cropTracker,
        transportTargetWidth: this.transportTargetWidth,
        transportTargetHeight: this.transportTargetHeight,
      });
      const geometry = planCropGeometry(
        crop, fullW, fullH, this.transportTargetWidth, this.transportTargetHeight,
      );
      const inferW = geometry.inferWidth;
      const inferH = geometry.inferHeight;
      let cropPlanarBuffer: ArrayBuffer | null = null;
      let cropRgbaBuffer: ArrayBuffer | null = null;
      let inferPlanar = inputRgb;
      let inferRgba = tightRgba;
      if (cropActive) {
        if (tightRgba) {
          cropRgbaBuffer = this.pool.acquire(inferW * inferH * 4);
          inferRgba = cropRgbaRect(tightRgba, fullW, fullH, crop, new Uint8Array(cropRgbaBuffer));
        } else if (inputRgb) {
          cropPlanarBuffer = this.pool.acquire(3 * inferW * inferH * 4);
          inferPlanar = cropPlanarRect(inputRgb, fullW, fullH, crop, new Float32Array(cropPlanarBuffer));
        }
      }
      return {
        crop,
        cropActive,
        inferW,
        inferH,
        targetW: geometry.targetWidth,
        targetH: geometry.targetHeight,
        inferPlanar,
        inferRgba,
        cropPlanarBuffer,
        cropRgbaBuffer,
      };
    }

    private async drainRunnerFrame(
      outcome: DrainOutcome,
      runnerPath: Extract<ReturnType<typeof selectRunnerPath>, { kind: 'runner-rgba' | 'worker-rgba' | 'runner-planar' }>,
      frame: number,
      inferW: number,
      inferH: number,
      targetW: number,
      targetH: number,
      crop: ReturnType<typeof decideFrameContent>['crop'],
      cropActive: boolean,
    ): Promise<void> {
      outcome.inferUsedRunner = true;
      const modelAssets = this.modelAssets;
      if (!modelAssets) {
        throw new Error('RealESRGAN runner binding has no model assets.');
      }
      const frameModelUrl = modelAssets.dynamicUrl;
      const frameModelUrlFp16: string | null = null;
      let result: RealEsrganFrameResult;
      if (runnerPath.kind === 'runner-rgba') {
        result = await this.runNativeRgbaFrame(frameModelUrl, runnerPath.rgba, inferW, inferH, targetW, targetH);
      } else if (runnerPath.kind === 'worker-rgba') {
        result = await this.runWorkerRgbaFrame(frameModelUrl, frameModelUrlFp16, runnerPath.rgba, inferW, inferH, targetW, targetH);
      } else {
        result = await this.runWorkerInference(frameModelUrl, frameModelUrlFp16, runnerPath.planar, inferW, inferH, targetW, targetH);
      }
      const targeted = targetW > 0 && targetH > 0;
      const expW = targeted ? targetW : inferW * 4;
      const expH = targeted ? targetH : inferH * 4;
      if (result.tiles) {
        if (result.tiles.outWidth !== inferW * 4 || result.tiles.outHeight !== inferH * 4) {
          throw new Error(`RealESRGAN runner returned tiles for ${result.tiles.outWidth}x${result.tiles.outHeight}; `
            + `expected ${inferW * 4}x${inferH * 4}.`);
        }
      } else if (result.data.length !== expW * expH * 4
          || result.width !== expW || result.height !== expH) {
        throw new Error(`RealESRGAN runner returned ${result.width}x${result.height} `
          + `(${result.data.length} bytes); expected ${expW}x${expH} (${expW * expH * 4}).`);
      }
      outcome.tKernel = performance.now() - outcome.t1;
      if (this.destroyed) return;
      outcome.t1 = performance.now();
      outcome.stage = 'present';
      if (this.frameJobs.claimPresentation(frame)) {
        if (this.presentedNative?.result.deref() === result && rectEquals(this.presentedNative.crop, crop)) {
          outcome.heldPresented = true;
          return;
        }
        this.presentedNative = null;
        if (result.tiles) {
          outcome.composeUsedGpu = cropActive
            ? this.writeCroppedComposedResult(result.tiles, crop)
            : this.writeComposedResult(result.tiles);
          outcome.servedNative = false;
        } else {
          if (cropActive) {
            this.presentCroppedResult(result.data, expW, expH, crop, targetW, targetH);
          } else {
            this.writeRgbaResult(result.data, result.width, result.height);
          }
          outcome.servedNative = runnerPath.kind === 'runner-rgba';
          if (outcome.servedNative) this.presentedNative = { result: new WeakRef(result), crop };
        }
        this.firstResultLanded = true;
      } else {
        this.frameJobs.notePresentedDropped();
      }
      outcome.tCompose = performance.now() - outcome.t1;
      this.logOutputColorDiag(result);
    }

    private async acquireReadback(
      outcome: DrainOutcome,
      claim: RealEsrganStagingClaim,
      pixels: number,
      useFastRgba: boolean,
    ): Promise<{
      readbackBytes: ArrayBuffer | null;
      inputRgbBuffer: ArrayBuffer | null;
      tightRgbaBuffer: ArrayBuffer | null;
      mapped: Uint8Array | null;
      tightDirect: boolean;
      unmap?: () => void;
    }> {
      const tightDirect = useFastRgba && this.readbackByteLength === 4 * pixels;
      const readbackBytes = tightDirect ? this.pool.acquire(this.readbackByteLength) : null;
      const inputRgbBuffer = useFastRgba ? null : this.pool.acquire(3 * pixels * 4);
      const tightRgbaBuffer = useFastRgba && !tightDirect ? this.pool.acquire(4 * pixels) : null;
      try {
        outcome.stage = 'map';
        await mapStagingBuffer(claim.buffer, this.device.queue);
        if (this.destroyed) {
          try { claim.buffer.unmap(); } catch { void 0; }
          if (readbackBytes) this.pool.release(readbackBytes);
          if (inputRgbBuffer) this.pool.release(inputRgbBuffer);
          if (tightRgbaBuffer) this.pool.release(tightRgbaBuffer);
          return {
            readbackBytes: null, inputRgbBuffer: null, tightRgbaBuffer: null,
            mapped: null, tightDirect,
          };
        }
        if (!tightDirect) {
          const mapped = viewMappedRange(claim.buffer.getMappedRange(), this.readbackByteLength);
          return {
            readbackBytes, inputRgbBuffer, tightRgbaBuffer, mapped, tightDirect,
            unmap: () => claim.buffer.unmap(),
          };
        }
        const mapped = new Uint8Array(readbackBytes!);
        try {
          outcome.stage = 'copy';
          copyMappedRange(claim.buffer.getMappedRange(), mapped);
        } finally {
          claim.buffer.unmap();
        }
        return { readbackBytes, inputRgbBuffer, tightRgbaBuffer, mapped, tightDirect };
      } catch (error) {
        try { claim.buffer.unmap(); } catch { void 0; }
        if (readbackBytes) this.pool.release(readbackBytes);
        if (inputRgbBuffer) this.pool.release(inputRgbBuffer);
        if (tightRgbaBuffer) this.pool.release(tightRgbaBuffer);
        throw error;
      }
    }

    private writeComposedResult(tiled: TiledInferenceResult): boolean {
      return this.output.writeComposedResult(tiled);
    }

    private writeRgbaResult(rgba: Uint8Array<ArrayBuffer>, width: number, height: number): void {
      this.output.writeRgbaResult(rgba, width, height);
    }

    private presentCroppedResult(
      rgba: Uint8Array<ArrayBuffer>,
      width: number,
      height: number,
      crop: ContentRect,
      targetWidth: number,
      targetHeight: number,
    ): void {
      this.output.presentCroppedResult(rgba, width, height, crop, targetWidth, targetHeight);
    }

    private writeCroppedComposedResult(tiled: TiledInferenceResult, crop: ContentRect): boolean {
      return this.output.writeCroppedComposedResult(tiled, crop);
    }

    private stretchNearestNeighbor(planarRgb: Float32Array, width: number, height: number): void {
      this.output.stretchNearestNeighbor(planarRgb, width, height);
    }

    private noteSkip(reason: 'slot' | 'busy' | 'queue'): void {
      if (reason === 'slot') this.skippedNoSlot += 1;
      else if (reason === 'busy') this.skippedBusy += 1;
      else this.skippedQueue += 1;
      const total = this.skippedNoSlot + this.skippedBusy + this.skippedQueue;
      if (total - this.skipLogAt >= 60) {
        this.skipLogAt = total;
        log.info(
          `[RealESRGAN] skipping arrivals: ${total} total `
          + `(no-slot ${this.skippedNoSlot}, busy ${this.skippedBusy}, queue ${this.skippedQueue})`,
        );
      }
    }

    private logInputColorDiag(planarRgb: Float32Array): void {
      if (this.colorDiagDone || this.colorDiagOutputDone || this.destroyed) return;
      this.colorDiagDone = true;
      try {
        log.info(formatColorDiag('in', this.inferenceWidth, this.inferenceHeight,
          colorDiagStatsFromPlanar(planarRgb, this.inferenceWidth, this.inferenceHeight)));
      } catch (e) {
        log.warn('[RealESRGAN] colordiag input failed', e);
      }
    }

    private logOutputColorDiag(result: RealEsrganFrameResult): void {
      if (!this.colorDiagDone || this.colorDiagOutputDone) return;
      this.colorDiagOutputDone = true;
      try {
        log.info(formatColorDiag('out', result.width, result.height,
          colorDiagStatsFromRgba(result.data, result.width, result.height)));
      } catch (e) {
        log.warn('[RealESRGAN] colordiag output failed', e);
      }
    }

    private handleInferenceError(error: unknown, stage: string): void {
      if (this.destroyed) return;
      this.inferenceErrors += 1;
      const message = errorMessage(error);
      if (!this.contextLostReported && /context lost/i.test(message)) {
        this.contextLostReported = true;
        log.warn('[RealESRGAN] WebGPU context lost; requesting device recovery', error);
        this.onDeviceContextLost?.();
      } else {
        log.warn(formatRealEsrganError(REALESRGAN_ERROR_CODES.PIPELINE_INFER_RETRY,
          'inference failed; retrying on next frame'
          + ` at drain stage=${stage}` + errorStack(error)), error);
      }
      if (!this.fatalReported && !this.firstResultLanded
          && this.inferenceErrors >= FATAL_INFERENCE_FAILURES) {
        this.fatalReported = true;
        log.error(
          '[RealESRGAN] %d inference failures without a single result; giving up on this pipeline',
          this.inferenceErrors,
        );
        this.onFatalInferenceFailure?.();
      }
    }

    private inferenceDepth(): number {
      const runnerDepth = this.runner?.maxInFlight ?? 1;
      const depth = Number.isInteger(runnerDepth) ? runnerDepth : 1;
      return Math.min(this.stagingSlots.count, Math.max(1, depth));
    }

    private recordPhaseSample(
      tCopy: number, tUnpack: number, tKernel: number,
      tCompose: number,
      composeUsedGpu: boolean, inferUsedRunner: boolean, servedNative: boolean,
    ): void {
      const a = this.phaseAccumulator ?? {
        n: 0, c: 0, r: 0, k: 0, g: 0, m: 0,
        runnerCount: 0, nativeCount: 0, gpuComposeCount: 0,
      };
      a.n += 1;
      a.c += tCopy;
      a.r += tUnpack;
      a.k += tKernel;
      if (composeUsedGpu) {
        a.g += tCompose;
      } else {
        a.m += tCompose;
      }
      if (inferUsedRunner) a.runnerCount += 1;
      if (servedNative) a.nativeCount += 1;
      if (composeUsedGpu) a.gpuComposeCount += 1;
      this.phaseAccumulator = a;
    }

    public getPhaseStats(): RealEsrganPhaseStats | null {
      const a = this.phaseAccumulator;
      if (!a || a.n === 0) return null;
      const precision: RealEsrganPrecision = this.runner?.precision ?? 'fp32';
      const snapshot: RealEsrganPhaseStats = {
        readbackMs: (a.c + a.r) / a.n,
        inferMs: a.k / a.n,
        composeMs: (a.g + a.m) / a.n,
        runnerPct: (a.runnerCount / a.n) * 100,
        nativePct: (a.nativeCount / a.n) * 100,
        gpuComposePct: (a.gpuComposeCount / a.n) * 100,
        precision,
        count: a.n,
      };
      this.phaseAccumulator = null;
      return snapshot;
    }

    public getOutputTexture(): GPUTexture {
      return this.outputTexture;
    }

    public getOutputDimensions(): { width: number; height: number } {
      return { width: this.outputWidth, height: this.outputHeight };
    }

    public destroy(): void {
      if (this.destroyed) return;
      this.destroyed = true;
      this.frameJobs.reset();
      const releases: Array<() => void> = [
        () => this.output.destroy(),
        () => this.textureFrame?.destroy(),
        () => this.downscaleTexture?.destroy(),
        () => this.stagingSlots.destroy(),
        () => this.outputTexture.destroy(),
        () => this.nativeCache.clear(),
        () => this.pool.clear(),
      ];
      for (const release of releases) {
        try {
          release();
        } catch (error) {
          log.warn('[RealESRGAN] Pipeline cleanup failed:', error);
        }
      }
    }

    public getSkippedFrames(): number {
      return this.frameJobs.skippedFrames + this.frameJobs.presentedDropped + this.frameJobs.staleSkippedFrames;
    }
  };
}

