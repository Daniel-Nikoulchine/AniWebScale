import type { RealEsrganBufferPool } from '../shared/realesrgan-buffer-pool';
import { adaptiveRealEsrganTiling } from '../shared/realesrgan-tile-geometry.js';
import { unpackReadback, unpackReadbackToPlanarRgb, copyMappedRange, type ReadbackFormat } from '../shared/realesrgan-readback';
import { inferTiledResults } from '../shared/realesrgan-tensor';
import { cropPlanarRect, cropRgbaRect, type LetterboxTracker } from '../shared/realesrgan-letterbox';
import type { StillframeTracker } from '../shared/realesrgan-stillframe';
import {
  decideFrameContent,
  planCropGeometry,
  shouldHoldPresentedResult,
  stillframeGeometryKey,
} from '../shared/realesrgan-frame-decision';
import { planInferenceInput, selectRunnerPath } from '../shared/realesrgan-inference-path';
import { withRealEsrganCode, REALESRGAN_ERROR_CODES } from '../shared/realesrgan-error-codes';
import type { RealEsrganOutputWriter } from './realesrgan-output-writer';
import type { RealEsrganFrameJobGate } from './realesrgan-frame-job';
import type { RealEsrganStagingClaim } from './realesrgan-staging-slots';
import type { RealEsrganFrameResult, RealEsrganInferenceRunner } from './realesrgan-worker-client';
import type { RealEsrganModelAssets } from './realesrgan-model-assets';
import type { RealEsrganExecutionConfig } from './realesrgan-session';
import type { RealEsrganInferenceCoordinator } from './realesrgan-inference-coordinator';

const MAP_ASYNC_TIMEOUT_MS = 8000;

const STALE_SKIP_BEHIND = 6;

export interface RealEsrganDrainHost {
  readonly readbackFormat: ReadbackFormat;
  readonly readbackByteLength: number;
  readonly inferenceWidth: number;
  readonly inferenceHeight: number;
  readonly transportTargetWidth: number;
  readonly transportTargetHeight: number;
  readonly pool: RealEsrganBufferPool;
  readonly cropTracker: LetterboxTracker;
  readonly stillTracker: StillframeTracker;
  readonly outputWriter: RealEsrganOutputWriter;
  readonly modelAssets: RealEsrganModelAssets | null;
  readonly execution: RealEsrganExecutionConfig | null;
  readonly tiling: { maxTileSize: number; overlap: number; singleTileMaxHeight: number };
  getRunner(): RealEsrganInferenceRunner | null;
  isDestroyed(): boolean;
  isFirstResultLanded(): boolean;
  markFirstResultLanded(): void;
  recordPhaseSample(
    tCopy: number, tUnpack: number, tKernel: number,
    tCompose: number, tUpload: number,
    composeUsedGpu: boolean, inferUsedRunner: boolean, servedNative: boolean,
    servedWorkerFp16: boolean,
  ): void;
  logInputColorDiag(planarRgb: Float32Array): void;
  logOutputColorDiag(result: RealEsrganFrameResult): void;
  handleInferenceError(error: unknown, stage: string): void;
}

export class RealEsrganDrainProcessor {
  private lastServedNative = false;

  constructor(
    private readonly host: RealEsrganDrainHost,
    private readonly inference: RealEsrganInferenceCoordinator,
    private readonly frameJobs: RealEsrganFrameJobGate,
  ) {}

  async drain(claim: RealEsrganStagingClaim, frame: number): Promise<void> {
    const host = this.host;
    if (host.isFirstResultLanded() && !host.isDestroyed()
        && this.frameJobs.shouldStaleSkip(frame, STALE_SKIP_BEHIND)) {
      this.frameJobs.noteStaleSkipped();
      return;
    }
    const pixels = host.inferenceWidth * host.inferenceHeight;
    const useFastRgba = planInferenceInput({
      hasRunner: host.getRunner() !== null,
      hasModelUrl: host.modelAssets !== null,
      rgbaCapable: typeof host.getRunner()?.runFrameRgba === 'function',
      readbackRgba8: host.readbackFormat === 'rgba8unorm',
      primed: host.isFirstResultLanded(),
    }) === 'tight-rgba';
    let readbackBytes: ArrayBuffer | null = null;
    let inputRgbBuffer: ArrayBuffer | null = null;
    let tightRgbaBuffer: ArrayBuffer | null = null;
    let cropPlanarBuffer: ArrayBuffer | null = null;
    let cropRgbaBuffer: ArrayBuffer | null = null;
    let tCopy = 0, tUnpack = 0, tKernel = 0, tCompose = 0, tUpload = 0;
    let composeUsedGpu = false;
    let inferUsedRunner = false;
    let servedNative = false;
    let servedWorkerFp16 = false;
    let heldPresented = false;
    let staleSkipped = false;
    let drainStage = 'enter';
    let t1 = performance.now();
    try {


      const tightDirect = useFastRgba && host.readbackByteLength === 4 * pixels;
      readbackBytes = host.pool.acquire(host.readbackByteLength);
      inputRgbBuffer = useFastRgba ? null : host.pool.acquire(3 * pixels * 4);
      tightRgbaBuffer = useFastRgba && !tightDirect ? host.pool.acquire(4 * pixels) : null;
      drainStage = 'map';
      await Promise.race([
        claim.buffer.mapAsync(GPUMapMode.READ),
        new Promise<never>((_, reject) => setTimeout(() => reject(withRealEsrganCode(
          new Error(`RealESRGAN readback map timed out after ${MAP_ASYNC_TIMEOUT_MS}ms`),
          REALESRGAN_ERROR_CODES.PIPELINE_INFER_RETRY,
        )), MAP_ASYNC_TIMEOUT_MS)),
      ]);
      if (host.isDestroyed()) return;
      const mapped = new Uint8Array(readbackBytes);
      try {
        drainStage = 'copy';
        copyMappedRange(claim.buffer.getMappedRange(), mapped);
      } finally {
        claim.buffer.unmap();
      }
      tCopy = performance.now() - t1;
      t1 = performance.now();

      drainStage = 'unpack';
      let inputRgb: Float32Array | null = null;
      let tightRgba: Uint8Array | null = null;
      if (tightDirect) {
        tightRgba = mapped;
      } else if (useFastRgba && tightRgbaBuffer) {
        tightRgba = unpackReadback(mapped, host.inferenceWidth, host.inferenceHeight, host.readbackFormat, new Uint8Array(tightRgbaBuffer));
      } else if (inputRgbBuffer) {
        inputRgb = new Float32Array(inputRgbBuffer);
        unpackReadbackToPlanarRgb(mapped, host.inferenceWidth, host.inferenceHeight, host.readbackFormat, inputRgb);
      } else {
        throw new Error('RealESRGAN drain has no input buffer for the active path.');
      }
      tUnpack = performance.now() - t1;

      drainStage = 'crop';
      const fullW = host.inferenceWidth;
      const fullH = host.inferenceHeight;
      const { crop, cropActive } = decideFrameContent({
        width: fullW,
        height: fullH,
        tightRgba,
        planar: inputRgb,
        cropTracker: host.cropTracker,
        transportTargetWidth: host.transportTargetWidth,
        transportTargetHeight: host.transportTargetHeight,
      });

      const geometry = planCropGeometry(
        crop, fullW, fullH, host.transportTargetWidth, host.transportTargetHeight,
      );
      const inferW = geometry.inferWidth;
      const inferH = geometry.inferHeight;
      const targetW = geometry.targetWidth;
      const targetH = geometry.targetHeight;
      let inferPlanar = inputRgb;
      let inferRgba = tightRgba;
      if (cropActive) {
        if (tightRgba) {
          cropRgbaBuffer = host.pool.acquire(inferW * inferH * 4);
          inferRgba = cropRgbaRect(tightRgba, fullW, fullH, crop, new Uint8Array(cropRgbaBuffer));
        } else if (inputRgb) {
          cropPlanarBuffer = host.pool.acquire(3 * inferW * inferH * 4);
          inferPlanar = cropPlanarRect(inputRgb, fullW, fullH, crop, new Float32Array(cropPlanarBuffer));
        }
      }

      drainStage = 'still';
      const hashBytes = inferRgba ?? (inferPlanar ? new Uint8Array(inferPlanar.buffer) : null);
      if (!hashBytes) throw new Error('RealESRGAN drain has no hashable inference input.');
      if (shouldHoldPresentedResult({
        stillTracker: host.stillTracker,
        hashBytes,
        geometryKey: stillframeGeometryKey(inferW, inferH, crop),
        firstResultLanded: host.isFirstResultLanded(),
      })) {
        servedNative = this.lastServedNative;
        heldPresented = true;
        return;
      }
      drainStage = 'diag-prime';
      if (inputRgb) host.logInputColorDiag(inputRgb);
      if (inputRgb && !host.isFirstResultLanded() && !host.isDestroyed()) {
        try {
          host.outputWriter.writePrimeFrame(inputRgb, host.inferenceWidth, host.inferenceHeight);
        } catch (e) {
          console.warn('[RealESRGAN] CPU prime fallback failed', e);
        }
      }
      if (host.isFirstResultLanded() && !host.isDestroyed()
          && this.frameJobs.shouldStaleSkip(frame, STALE_SKIP_BEHIND)) {
        this.frameJobs.noteStaleSkipped();
        staleSkipped = true;
        return;
      }
      t1 = performance.now();

      drainStage = 'infer';
      const runnerPath = selectRunnerPath({
        runner: host.getRunner(),
        modelUrl: host.modelAssets?.dynamicUrl ?? null,
        rgba: inferRgba,
        planar: inferPlanar,
      });
      if (runnerPath.kind === 'runner-rgba' || runnerPath.kind === 'runner-planar') {
        inferUsedRunner = true;
        const modelAssets = host.modelAssets;
        if (!modelAssets) {
          throw new Error('RealESRGAN runner binding has no model assets.');
        }
        const frameModelUrl = modelAssets.urlForShape(inferW, inferH);
        let result: RealEsrganFrameResult;
        if (runnerPath.kind === 'runner-rgba') {
          result = await this.inference.runNativeRgbaFrame(frameModelUrl, runnerPath.rgba, inferW, inferH, targetW, targetH);
        } else {
          const fp16Url = host.execution?.preferFloat16 ? modelAssets.fp16Url : null;
          result = await this.inference.runWorkerInference(frameModelUrl, fp16Url, runnerPath.planar, inferW, inferH, targetW, targetH);
        }
        const targeted = targetW > 0 && targetH > 0;
        const expW = targeted ? targetW : inferW * 4;
        const expH = targeted ? targetH : inferH * 4;
        const expectedLength = expW * expH * 4;
        if (result.data.length !== expectedLength
            || result.width !== expW || result.height !== expH) {
          throw new Error(`RealESRGAN runner returned ${result.width}x${result.height} `
            + `(${result.data.length} bytes); expected ${expW}x${expH} (${expectedLength}).`);
        }
        tKernel = performance.now() - t1;
        if (host.isDestroyed()) return;
        t1 = performance.now();
        drainStage = 'present';
        if (this.frameJobs.claimPresentation(frame)) {
          if (cropActive) {
            host.outputWriter.presentCroppedResult(result.data, expW, expH, crop, targetW, targetH);
          } else {
            host.outputWriter.writeRgbaResult(result.data, result.width, result.height);
          }
          servedNative = inferRgba !== null;
          servedWorkerFp16 = result.precision === 'fp16';
          this.lastServedNative = servedNative;
          host.markFirstResultLanded();
        } else {
          this.frameJobs.notePresentedDropped();
        }
        tCompose = performance.now() - t1;
        host.logOutputColorDiag(result);
      } else if (runnerPath.kind === 'session') {
        const tiled = await inferTiledResults({
          inputRgb: runnerPath.planar,
          width: inferW,
          height: inferH,
          ...adaptiveRealEsrganTiling(inferW, inferH, host.tiling),
          infer: (tileRgb, tileWidth, tileHeight) => this.inference.runSessionInference(tileRgb, tileWidth, tileHeight),
        });
        tKernel = performance.now() - t1;
        if (host.isDestroyed()) return;
        t1 = performance.now();
        drainStage = 'present';
        if (this.frameJobs.claimPresentation(frame)) {
          if (cropActive) {
            composeUsedGpu = host.outputWriter.writeCroppedComposedResult(tiled, crop);
          } else {
            composeUsedGpu = host.outputWriter.writeComposedResult(tiled);
          }
          servedNative = false;
          this.lastServedNative = false;
          host.markFirstResultLanded();
        } else {
          this.frameJobs.notePresentedDropped();
        }
        tCompose = performance.now() - t1;
      } else {
        throw new Error(runnerPath.hasRunnerBinding
          ? 'RealESRGAN drain has no inference input for the active path.'
          : 'RealESRGAN drain has no planar input for the main-thread path.');
      }
    } catch (error) {
      host.handleInferenceError(error, drainStage);
    } finally {
      if (readbackBytes) host.pool.release(readbackBytes);
      if (inputRgbBuffer) host.pool.release(inputRgbBuffer);
      if (tightRgbaBuffer) host.pool.release(tightRgbaBuffer);
      if (cropPlanarBuffer) host.pool.release(cropPlanarBuffer);
      if (cropRgbaBuffer) host.pool.release(cropRgbaBuffer);
      if (!heldPresented && !staleSkipped) {
        host.recordPhaseSample(tCopy, tUnpack, tKernel, tCompose, tUpload, composeUsedGpu, inferUsedRunner, servedNative, servedWorkerFp16);
      }
    }
  }
}
