import type { InferenceSession, Tensor } from 'onnxruntime-web';
import type { RealEsrganPhaseStats, RealEsrganPrecision } from '../types';
import { RealEsrganBufferPool } from '../shared/realesrgan-buffer-pool';
import { RealEsrganFrameScheduler } from '../shared/realesrgan-pacing';
import {
  copyMappedRange,
  planReadback,
  planUpload,
  unpackReadback,
  unpackReadbackToPlanarRgb,
  type ReadbackFormat,
} from '../shared/realesrgan-readback';
import { adaptiveRealEsrganTiling } from '../shared/realesrgan-tile-geometry.js';
import {
  composeTileResults,
  inferTiledResults,
  isSingleFullCoverTile,
  rgbPlanarToPaddedRgba,
  type TiledInferenceResult,
} from '../shared/realesrgan-tensor';
import {
  contentRectKey,
  cropPlanarRect,
  cropRgbaRect,
  LetterboxTracker,
  type ContentRect,
} from '../shared/realesrgan-letterbox';
import { StillframeTracker } from '../shared/realesrgan-stillframe';
import {
  decideCropPaste,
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
import { RealEsrganGpuComposer } from './realesrgan-compose';
import { RealEsrganStagingSlots, type RealEsrganStagingClaim } from './realesrgan-staging-slots';
import type { RealEsrganInferenceRunner, RealEsrganFrameResult } from './realesrgan-worker-client';
import type { RealEsrganModelAssets } from './realesrgan-model-assets';
import { RealEsrganFrameJobRunner } from './realesrgan-frame-job';
import type { RealEsrganExecutionConfig } from './realesrgan-session';
import { RealEsrganRunnerGuard } from './realesrgan-runner-guard';
import type { Anime4KPipeline, PipelineConstructor, PipelineGpuDevice } from './pipeline-types';

export interface RealEsrganTilingConfig {
  maxTileSize: number;
  overlap: number;
  singleTileMaxHeight: number;
}

export const DEFAULT_REALESRGAN_TILING: RealEsrganTilingConfig = {
  maxTileSize: 512,
  overlap: 24,
  singleTileMaxHeight: 512,
};

const POOL_MAX_TOTAL_BYTES = 512 * 1024 * 1024;

export const FATAL_INFERENCE_FAILURES = 4;

function errorMessage(error: unknown): string {
  try {
    const message = (error as { message?: unknown })?.message;
    if (typeof message === 'string' && message) return message;
  } catch { void 0; }
  try {
    return String(error);
  } catch {
    return '<unreadable cross-compartment error>';
  }
}

function errorStack(error: unknown): string {
  try {
    const stack = (error as { stack?: unknown })?.stack;
    return typeof stack === 'string' && stack ? `\n${stack}` : '';
  } catch { void 0; }
  return '';
}

const MAP_ASYNC_TIMEOUT_MS = 8000;
const STALE_SKIP_BEHIND = 6;
const SESSION_CREATE_TIMEOUT_MS = 30_000;
const SESSION_RUN_TIMEOUT_MS = 30_000;

async function withInferenceTimeout<T>(operation: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(withRealEsrganCode(
          new Error(message), REALESRGAN_ERROR_CODES.PIPELINE_INFER_RETRY,
        )), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

type OrtTensorConstructor = typeof import('onnxruntime-web')['Tensor'];

let ortTensorPromise: Promise<OrtTensorConstructor> | null = null;

function loadOrtTensor(): Promise<OrtTensorConstructor> {
  ortTensorPromise ??= import('onnxruntime-web').then(
    module => module.Tensor,
    error => {
      ortTensorPromise = null;
      throw error;
    },
  );
  return ortTensorPromise;
}

const downscaleWGSL = `
struct VertexOutput {
  @builtin(position) position: vec4f,
  @location(0) uv: vec2f,
}

@vertex
fn vertexMain(@builtin(vertex_index) index: u32) -> VertexOutput {
  const positions = array(
    vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0),
    vec2f(1.0, 1.0), vec2f(-1.0, 1.0), vec2f(1.0, -1.0)
  );
  const uvs = array(
    vec2f(0.0, 1.0), vec2f(1.0, 1.0), vec2f(0.0, 0.0),
    vec2f(1.0, 0.0), vec2f(0.0, 0.0), vec2f(1.0, 1.0)
  );
  var output: VertexOutput;
  output.position = vec4f(positions[index], 0.0, 1.0);
  output.uv = uvs[index];
  return output;
}

@group(0) @binding(0) var sourceSampler: sampler;
@group(0) @binding(1) var sourceTexture: texture_2d<f32>;

@fragment
fn fragmentMain(@location(0) uv: vec2f) -> @location(0) vec4f {
  return textureSample(sourceTexture, sourceSampler, uv);
}
`;

interface PipelineDescriptor {
  device: PipelineGpuDevice;
  inputTexture: GPUTexture;
  nativeDimensions?: { width: number; height: number };
  targetDimensions?: { width: number; height: number };
  params?: { [key: string]: unknown };
  onDeviceContextLost?: () => void;
  onFatalInferenceFailure?: () => void;
}

function isReadbackFormat(format: GPUTextureFormat): format is ReadbackFormat {
  return format === 'rgba8unorm' || format === 'rgba16float';
}

function parseMaxInferenceHeight(params: { [key: string]: unknown } | undefined): number | null {
  const value = params?.maxInferenceHeight;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  return Math.floor(value);
}

function runnerSupportsTargetDownscale(runner: RealEsrganInferenceRunner | null | undefined): boolean {
  return runner?.kind === 'native';
}

export interface RealEsrganRunnerBinding {
  runner: RealEsrganInferenceRunner;
  modelAssets: RealEsrganModelAssets;
  onRunnerDead?: (runner: RealEsrganInferenceRunner) => unknown;
}

export function createRealEsrganPipelineClass(
  binding: RealEsrganRunnerBinding | null = null,
  getSession: ((width: number, height: number) => Promise<InferenceSession>) | null = null,
  execution: RealEsrganExecutionConfig | null = null,
): PipelineConstructor {
  return class RealEsrganPipeline implements Anime4KPipeline {
    public readonly capabilities = {
      afterSubmit: true,
      outputDimensions: true,
      phaseStats: true,
      skippedFrames: true,
    } as const;
    private readonly device: PipelineGpuDevice;
    private readonly inputTexture: GPUTexture;
    private readonly outputTexture: GPUTexture;
    private readonly stagingSlots: RealEsrganStagingSlots;
    private readonly stagingBufferCount = 8;
    private readonly readbackFormat: ReadbackFormat;
    private readonly readbackBytesPerRow: number;
    private readonly readbackByteLength: number;
    private readonly frameJobs = new RealEsrganFrameJobRunner<RealEsrganStagingClaim, void>(
      new RealEsrganFrameScheduler(),
    );
    private onRunnerDead: ((runner: RealEsrganInferenceRunner) => unknown) | null = null;
    private readonly getSession: ((width: number, height: number) => Promise<InferenceSession>) | null;
    private lastServedNative = false;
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
    private readonly downscaleBindGroup: GPUBindGroup | null = null;
    private readonly downscaleBindGroupLayout: GPUBindGroupLayout;
    private readonly primePipeline: GPURenderPipeline;
    private readonly primeBindGroup: GPUBindGroup;
    private composer: RealEsrganGpuComposer | null;
    private gpuComposeFailures = 0;
    private outputPrimed = false;
    private cropBarsKey: string | null = null;
    private consecutiveCropSkips = 0;
    private colorDiagDone = false;
    private colorDiagOutputDone = false;
    private firstResultLanded = false;
    private runner: RealEsrganInferenceRunner | null;
    private readonly modelAssets: RealEsrganModelAssets | null;
    private readonly runnerGuard = new RealEsrganRunnerGuard({
      onTimeout: (attempt, max, error) => {
        console.warn(formatRealEsrganError(REALESRGAN_ERROR_CODES.WORKER_TIMEOUT,
          `runner inference timed out (${attempt}/${max}); retrying runner next frame`),
          error,
        );
      },
      onRunnerDead: async error => {
        if (this.destroyed) {
          this.runner = null;
          return;
        }
        console.warn(formatRealEsrganError(REALESRGAN_ERROR_CODES.WORKER_FAILED,
          'runner inference failed; disabling runner, main-thread session takes over'), error);
        const dead = this.runner;
        this.runner = null;
        if (dead) await this.onRunnerDead?.(dead);
      },
      warmFallback: async () => {
        if (this.destroyed) return;
        await this.ensureFallbackSession();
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
    private destroyed = false;
    private phaseAccumulator: {
      n: number;
      c: number; r: number; k: number;
      g: number; m: number; u: number;
      runnerCount: number;
      nativeCount: number;
      workerFp16Count: number;
      gpuComposeCount: number;
    } | null = null;
    private readonly onDeviceContextLost: (() => void) | null;
    private contextLostReported = false;
    private readonly onFatalInferenceFailure: (() => void) | null;
    private fatalReported = false;
    private readonly execution: RealEsrganExecutionConfig | null;

    constructor({ device, inputTexture, params, targetDimensions, onDeviceContextLost, onFatalInferenceFailure }: PipelineDescriptor) {
      this.device = device;
      this.execution = execution;
      this.inputTexture = inputTexture;
      this.onDeviceContextLost = onDeviceContextLost ?? null;
      this.onFatalInferenceFailure = onFatalInferenceFailure ?? null;
      this.inputWidth = inputTexture.width;
      this.inputHeight = inputTexture.height;

      if (!isReadbackFormat(inputTexture.format)) {
        throw new Error(`RealESRGAN cannot read back texture format ${inputTexture.format}.`);
      }
      this.readbackFormat = inputTexture.format;

      const maxHeight = parseMaxInferenceHeight(params);
      if (maxHeight !== null && this.inputHeight > maxHeight) {
        this.inferenceHeight = maxHeight;
        this.inferenceWidth = Math.max(1, Math.round(this.inputWidth * maxHeight / this.inputHeight));
      } else {
        this.inferenceHeight = this.inputHeight;
        this.inferenceWidth = this.inputWidth;
      }

      const fullOutW = this.inferenceWidth * 4;
      const fullOutH = this.inferenceHeight * 4;
      const canDownscale = runnerSupportsTargetDownscale(binding?.runner);
      const targetW = Math.floor(targetDimensions?.width ?? 0);
      const targetH = Math.floor(targetDimensions?.height ?? 0);
      if (canDownscale && targetW > 0 && targetH > 0 && (targetW < fullOutW || targetH < fullOutH)) {
        const byWidth = Math.min(targetW, fullOutW);
        const byHeight = Math.round(byWidth * fullOutH / fullOutW);
        if (byHeight <= targetH) {
          this.outputWidth = byWidth;
          this.outputHeight = byHeight;
        } else {
          this.outputHeight = Math.min(targetH, fullOutH);
          this.outputWidth = Math.round(this.outputHeight * fullOutW / fullOutH);
        }
        this.transportTargetWidth = this.outputWidth;
        this.transportTargetHeight = this.outputHeight;
      } else {
        this.outputWidth = fullOutW;
        this.outputHeight = fullOutH;
        this.transportTargetWidth = 0;
        this.transportTargetHeight = 0;
      }

      this.downscaleBindGroupLayout = device.createBindGroupLayout({
        entries: [
          { binding: 0, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
          { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: {} },
        ],
      });

      if (this.inferenceWidth !== this.inputWidth || this.inferenceHeight !== this.inputHeight) {
        this.downscaleTexture = device.createTexture({
          label: 'RealESRGAN inference downscale',
          size: [this.inferenceWidth, this.inferenceHeight, 1],
          format: this.readbackFormat,
          usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
        });
        this.downscalePipeline = device.createRenderPipeline({
          label: 'RealESRGAN downscale',
          layout: device.createPipelineLayout({ bindGroupLayouts: [this.downscaleBindGroupLayout] }),
          vertex: {
            module: device.createShaderModule({ code: downscaleWGSL }),
            entryPoint: 'vertexMain',
          },
          fragment: {
            module: device.createShaderModule({ code: downscaleWGSL }),
            entryPoint: 'fragmentMain',
            targets: [{ format: this.readbackFormat }],
          },
          primitive: { topology: 'triangle-list' },
        });
        this.downscaleBindGroup = device.createBindGroup({
          layout: this.downscaleBindGroupLayout,
          entries: [
            { binding: 0, resource: device.createSampler({ minFilter: 'linear', magFilter: 'linear' }) },
            { binding: 1, resource: this.inputTexture.createView() },
          ],
        });
      }

      const plan = planReadback(this.inferenceWidth, this.inferenceHeight, this.readbackFormat);
      this.readbackBytesPerRow = plan.bytesPerRow;
      this.readbackByteLength = plan.byteLength;
      this.stagingSlots = new RealEsrganStagingSlots(device, {
        count: this.stagingBufferCount,
        size: Math.max(1, plan.byteLength),
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
        label: 'RealESRGAN readback staging',
      });

      this.outputTexture = device.createTexture({
        label: 'RealESRGAN output',
        size: [this.outputWidth, this.outputHeight, 1],
        format: 'rgba8unorm',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
      });
      this.primePipeline = device.createRenderPipeline({
        label: 'RealESRGAN output prime',
        layout: device.createPipelineLayout({ bindGroupLayouts: [this.downscaleBindGroupLayout] }),
        vertex: {
          module: device.createShaderModule({ code: downscaleWGSL }),
          entryPoint: 'vertexMain',
        },
        fragment: {
          module: device.createShaderModule({ code: downscaleWGSL }),
          entryPoint: 'fragmentMain',
          targets: [{ format: 'rgba8unorm' }],
        },
        primitive: { topology: 'triangle-list' },
      });
      this.primeBindGroup = device.createBindGroup({
        layout: this.downscaleBindGroupLayout,
        entries: [
          { binding: 0, resource: device.createSampler({ minFilter: 'linear', magFilter: 'linear' }) },
          { binding: 1, resource: this.inputTexture.createView() },
        ],
      });
      const gpuComposer = RealEsrganGpuComposer.tryCreate(device as unknown as GPUDevice, this.outputTexture);
      this.composer = gpuComposer;
      this.runner = binding?.runner ?? null;
      this.modelAssets = binding?.modelAssets ?? null;
      this.onRunnerDead = binding?.onRunnerDead ?? null;
      this.getSession = getSession;
      const maxFrameDim = this.runner?.maxFrameDim;
      if (maxFrameDim !== undefined
        && (this.inferenceWidth > maxFrameDim || this.inferenceHeight > maxFrameDim)) {
        console.warn(`[RealESRGAN] inference ${this.inferenceWidth}x${this.inferenceHeight} exceeds the runner limit ${maxFrameDim}; this video uses the main-thread session.`);
        this.runner = null;
      }
      if (!this.runner && getSession) {
        void this.ensureFallbackSession().then(
          () => undefined,
          (error) => {
            console.warn('[RealESRGAN] fallback session warmup failed; first frame will build it', error);
          },
        );
      }
      if (this.runner) {
        this.runner.onFramePath = path => {
          console.info('[RealESRGAN] runner composition path:', path);
        };
        const kind = typeof this.runner.runFrameRgba === 'function' ? 'native' : 'worker';
        console.info(`[RealESRGAN] pipeline runner=${kind} depth=${this.inferenceDepth()} `
          + `infer=${this.inferenceWidth}x${this.inferenceHeight}`);
      }
    }

    public pass(encoder: GPUCommandEncoder): void {
      if (this.destroyed) return;
      this.frameCounter += 1;
      const frame = this.frameCounter;
      this.primeOutputTexture(encoder, this.frameCounter);
      const leaked = this.stagingSlots.releasePending();
      if (leaked) {
        this.frameJobs.noteSkipped(leaked.frame);
        this.noteSkip('queue');
      }
      const claim = this.stagingSlots.claim();
      if (!claim) {
        this.frameJobs.noteSkipped(frame);
        this.noteSkip('slot');
        return;
      }
      try {
        this.encodeReadbackCopy(encoder, claim, frame);
      } catch (error) {
        this.stagingSlots.release(claim);
        this.frameJobs.noteSkipped(frame);
        this.noteSkip('queue');
        throw error;
      }
    }

    private encodeReadbackCopy(encoder: GPUCommandEncoder, claim: RealEsrganStagingClaim, frame: number): void {
      const stagingBuffer = claim.buffer;
      let readbackSource = this.inputTexture;
      if (this.downscaleTexture && this.downscalePipeline && this.downscaleBindGroup) {
        const renderPass = encoder.beginRenderPass({
          colorAttachments: [{
            view: this.downscaleTexture.createView(),
            loadOp: 'clear',
            storeOp: 'store',
          }],
        });
        renderPass.setPipeline(this.downscalePipeline);
        renderPass.setBindGroup(0, this.downscaleBindGroup);
        renderPass.draw(6);
        renderPass.end();
        readbackSource = this.downscaleTexture;
      }
      encoder.copyTextureToBuffer(
        { texture: readbackSource },
        { buffer: stagingBuffer, bytesPerRow: this.readbackBytesPerRow },
        [this.inferenceWidth, this.inferenceHeight, 1],
      );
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
      void this.device.queue.onSubmittedWorkDone().then(() => {
        const submitted = this.frameJobs.submitStagingFrame(
          frame,
          claim,
          released => { this.stagingSlots.release(released); },
          this.inferenceDepth(),
          drainClaim => this.drainFrame(drainClaim, frame),
        );
        if (!submitted) {
          this.noteSkip('busy');
        }
      }).catch(() => {
        this.stagingSlots.release(claim);
        this.frameJobs.noteSkipped(frame);
        this.noteSkip('queue');
      });
    }

    private primeOutputTexture(encoder: GPUCommandEncoder, frameCounter: number): void {
      if (this.destroyed) return;
      if (this.outputPrimed && this.firstResultLanded) return;
      this.outputPrimed = true;
      try {
        if (frameCounter <= 2) {
          console.info('[RealESRGAN] priming output', this.outputTexture.width, 'x', this.outputTexture.height,
            'from', this.inputWidth, 'x', this.inputHeight, 'fmt', this.outputTexture.format);
        }
        this.device.pushErrorScope('validation');
        try {
          const renderPass = encoder.beginRenderPass({
            colorAttachments: [{
              view: this.outputTexture.createView(),
              loadOp: 'clear',
              clearValue: { r: 0, g: 0, b: 0, a: 1 },
              storeOp: 'store',
            }],
          });
          renderPass.setPipeline(this.primePipeline);
          renderPass.setBindGroup(0, this.primeBindGroup);
          renderPass.draw(6);
          renderPass.end();
        } finally {
          void this.device.popErrorScope().then(error => {
            if (error) console.warn('[RealESRGAN] prime validation error:', error.message);
          }, () => undefined);
        }
      } catch (error) {
        console.warn('[RealESRGAN] output texture priming failed; first frames may be black', error);
      }
    }

    private writeComposedResult(tiled: TiledInferenceResult): boolean {
      if (this.composer) {
        try {
          if (this.composer.compose(tiled.tiles, tiled.outWidth, tiled.outHeight, tiled.featherWindow)) {
            this.gpuComposeFailures = 0;
            return true;
          }
        } catch (error) {
          this.gpuComposeFailures += 1;
          if (this.gpuComposeFailures >= 3) {
            console.warn('[RealESRGAN] GPU compose failed repeatedly; retiring the composer', error);
            try {
              this.composer.destroy();
            } catch { void 0; }
            this.composer = null;
          } else {
            console.warn('[RealESRGAN] GPU compose failed for this frame; using CPU composer', error);
          }
        }
      }
      const outPixels = tiled.outWidth * tiled.outHeight;
      if (isSingleFullCoverTile(tiled)) {
        const composed = composeTileResults(tiled);
        this.writeResult(composed.rgb, composed.width, composed.height);
        return false;
      }
      const accumulatorBuffer = this.pool.acquire(3 * outPixels * 4);
      const weightSumBuffer = this.pool.acquire(outPixels * 4);
      try {
        const composed = composeTileResults(
          tiled,
          new Float32Array(accumulatorBuffer),
          new Float32Array(weightSumBuffer),
        );
        this.writeResult(composed.rgb, composed.width, composed.height);
        return false;
      } finally {
        this.pool.release(accumulatorBuffer);
        this.pool.release(weightSumBuffer);
      }
    }

    private writeRgbaResult(rgba: Uint8Array<ArrayBuffer>, width: number, height: number): void {
      this.cropBarsKey = null;
      this.consecutiveCropSkips = 0;
      this.writeRgbaSubview(rgba, width, height, 0, 0);
    }

    private writeRgbaSubview(rgba: Uint8Array<ArrayBuffer>, width: number, height: number, ox: number, oy: number): void {
      const { bytesPerRow } = planUpload(width, height);
      const tightRowBytes = width * 4;
      const origin = { x: ox, y: oy };
      if (bytesPerRow === tightRowBytes) {
        this.device.queue.writeTexture(
          { texture: this.outputTexture, origin },
          rgba,
          { bytesPerRow, rowsPerImage: height },
          [width, height, 1],
        );
        return;
      }
      const uploadBuffer = this.pool.acquire(bytesPerRow * height);
      try {
        const padded = new Uint8Array(uploadBuffer);
        for (let row = 0; row < height; row += 1) {
          padded.set(rgba.subarray(row * tightRowBytes, (row + 1) * tightRowBytes), row * bytesPerRow);
        }
        this.device.queue.writeTexture(
          { texture: this.outputTexture, origin },
          padded,
          { bytesPerRow, rowsPerImage: height },
          [width, height, 1],
        );
      } finally {
        this.pool.release(uploadBuffer);
      }
    }

    private presentCroppedResult(
      rgba: Uint8Array<ArrayBuffer>,
      width: number,
      height: number,
      crop: ContentRect,
      targetWidth: number,
      targetHeight: number,
    ): void {
      const outW = this.outputWidth;
      const outH = this.outputHeight;
      const targeted = targetWidth > 0 && targetHeight > 0;
      const rw = targeted ? targetWidth : width;
      const rh = targeted ? targetHeight : height;
      if (width !== rw || height !== rh) {
        throw new Error(`RealESRGAN crop result ${width}x${height} does not match `
          + `its transport target ${rw}x${rh}.`);
      }
      const decision = decideCropPaste(
        crop, this.inferenceWidth, this.inferenceHeight, outW, outH, rw, rh,
      );
      if (decision.kind === 'skip') {
        this.frameJobs.notePresentedDropped();
        this.consecutiveCropSkips += 1;
        if (this.consecutiveCropSkips >= FATAL_INFERENCE_FAILURES) {
          throw new Error(`RealESRGAN crop result ${rw}x${rh} cannot be presented `
            + `in ${outW}x${outH} (${this.consecutiveCropSkips} consecutive skips).`);
        }
        return;
      }
      this.consecutiveCropSkips = 0;
      const { ox, oy } = decision.paste;
      this.writeRgbaSubview(rgba, width, height, ox, oy);
      this.ensureCropBarsFilled(crop, ox, oy, rw, rh);
    }

    private ensureCropBarsFilled(crop: ContentRect, ox: number, oy: number, rw: number, rh: number): void {
      const key = `${this.outputWidth}x${this.outputHeight}:${contentRectKey(crop)}`;
      if (this.cropBarsKey === key) return;
      const outW = this.outputWidth;
      const outH = this.outputHeight;
      const bars: Array<[number, number, number, number]> = [
        [0, 0, outW, oy],
        [0, oy + rh, outW, outH - oy - rh],
        [0, oy, ox, rh],
        [ox + rw, oy, outW - ox - rw, rh],
      ];
      for (const [bx, by, bw, bh] of bars) {
        if (bw <= 0 || bh <= 0) continue;
        this.writeBlackRect(bx, by, bw, bh);
      }
      this.cropBarsKey = key;
    }

    private writeBlackRect(x: number, y: number, width: number, height: number): void {
      const { bytesPerRow } = planUpload(width, height);
      const black = new Uint8Array(bytesPerRow * height);
      for (let row = 0; row < height; row += 1) {
        const base = row * bytesPerRow;
        for (let col = 0; col < width; col += 1) black[base + col * 4 + 3] = 255;
      }
      this.device.queue.writeTexture(
        { texture: this.outputTexture, origin: { x, y } },
        black,
        { bytesPerRow, rowsPerImage: height },
        [width, height, 1],
      );
    }

    private writeCroppedComposedResult(tiled: TiledInferenceResult, crop: ContentRect): boolean {
      if (isSingleFullCoverTile(tiled)) {
        const composed = composeTileResults(tiled);
        const tightRowBytes = composed.width * 4;
        const rgbaBuffer = this.pool.acquire(tightRowBytes * composed.height);
        try {
          const rgba = rgbPlanarToPaddedRgba(
            composed.rgb, composed.width, composed.height, tightRowBytes, new Uint8Array(rgbaBuffer),
          );
          this.presentCroppedResult(rgba, composed.width, composed.height, crop, 0, 0);
        } finally {
          this.pool.release(rgbaBuffer);
        }
        return false;
      }
      const outPixels = tiled.outWidth * tiled.outHeight;
      const accumulatorBuffer = this.pool.acquire(3 * outPixels * 4);
      const weightSumBuffer = this.pool.acquire(outPixels * 4);
      try {
        const composed = composeTileResults(
          tiled,
          new Float32Array(accumulatorBuffer),
          new Float32Array(weightSumBuffer),
        );
        const tightRowBytes = composed.width * 4;
        const rgbaBuffer = this.pool.acquire(tightRowBytes * composed.height);
        try {
          const rgba = rgbPlanarToPaddedRgba(
            composed.rgb, composed.width, composed.height, tightRowBytes, new Uint8Array(rgbaBuffer),
          );
          this.presentCroppedResult(rgba, composed.width, composed.height, crop, 0, 0);
        } finally {
          this.pool.release(rgbaBuffer);
        }
        return false;
      } finally {
        this.pool.release(accumulatorBuffer);
        this.pool.release(weightSumBuffer);
      }
    }

    private writeResult(planarRgb: Float32Array, width: number, height: number): void {
      this.cropBarsKey = null;
      if (width !== this.outputWidth || height !== this.outputHeight) {
        this.writeStretchedFallback(planarRgb, width, height);
        return;
      }
      const { bytesPerRow } = planUpload(width, height);
      const uploadBuffer = this.pool.acquire(bytesPerRow * height);
      try {
        const padded = rgbPlanarToPaddedRgba(planarRgb, width, height, bytesPerRow, new Uint8Array(uploadBuffer));
        this.device.queue.writeTexture(
          { texture: this.outputTexture },
          padded,
          { bytesPerRow, rowsPerImage: height },
          [width, height, 1],
        );
      } finally {
        this.pool.release(uploadBuffer);
      }
    }

    private writePrimeFrame(planarRgb: Float32Array, width: number, height: number): void {
      this.stretchNearestNeighbor(planarRgb, width, height);
    }

    private writeStretchedFallback(planarRgb: Float32Array, width: number, height: number): void {
      this.stretchNearestNeighbor(planarRgb, width, height);
    }

    private stretchNearestNeighbor(planarRgb: Float32Array, width: number, height: number): void {
      const outW = this.outputWidth;
      const outH = this.outputHeight;
      const { bytesPerRow } = planUpload(outW, outH);
      const uploadBuffer = this.pool.acquire(bytesPerRow * outH);
      try {
        const padded = new Uint8Array(uploadBuffer);
        const srcPixels = width * height;
        const sxScale = width / outW;
        const syScale = height / outH;
        for (let y = 0; y < outH; y += 1) {
          const srcY = Math.min(height - 1, (y * syScale) | 0);
          const srcRow = srcY * width;
          const dstOff = y * bytesPerRow;
          for (let x = 0; x < outW; x += 1) {
            const srcX = Math.min(width - 1, (x * sxScale) | 0);
            const srcIdx = srcRow + srcX;
            const r = Math.round(Math.min(1, Math.max(0, planarRgb[srcIdx])) * 255);
            const g = Math.round(Math.min(1, Math.max(0, planarRgb[srcIdx + srcPixels])) * 255);
            const b = Math.round(Math.min(1, Math.max(0, planarRgb[srcIdx + 2 * srcPixels])) * 255);
            const o = dstOff + x * 4;
            padded[o] = r; padded[o + 1] = g; padded[o + 2] = b; padded[o + 3] = 255;
          }
        }
        this.device.queue.writeTexture(
          { texture: this.outputTexture },
          padded,
          { bytesPerRow, rowsPerImage: outH },
          [outW, outH, 1],
        );
      } finally {
        this.pool.release(uploadBuffer);
      }
    }

    private destroyComposer(): void {
      try {
        this.composer?.destroy();
      } catch { void 0; }
      this.composer = null;
    }

    private ensureFallbackSessionFor(width: number, height: number): Promise<InferenceSession> {
      if (!this.getSession) {
        return Promise.reject(new Error('RealESRGAN main-thread fallback session is unavailable.'));
      }
      return withInferenceTimeout(
        this.getSession(width, height),
        SESSION_CREATE_TIMEOUT_MS,
        `RealESRGAN fallback session build timed out after ${SESSION_CREATE_TIMEOUT_MS}ms`,
      );
    }

    private ensureFallbackSession(): Promise<InferenceSession> {
      return this.ensureFallbackSessionFor(this.inferenceWidth, this.inferenceHeight);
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
      return this.runnerGuard.guard(() => runner.runFrameRgba!(
        modelUrl, width, height, rgba,
        targetWidth, targetHeight,
      ));
    }

    private async runSessionInference(tileRgb: Float32Array, tileWidth: number, tileHeight: number): Promise<Float32Array> {
      const fallback = await this.ensureFallbackSessionFor(tileWidth, tileHeight);
      const OrtTensor = await loadOrtTensor();
      const inputName = fallback.inputNames[0] ?? 'input';
      const outputName = fallback.outputNames[0] ?? 'output';
      const input = new OrtTensor('float32', tileRgb, [1, 3, tileHeight, tileWidth]);
      const outputs = await withInferenceTimeout(
        fallback.run({ [inputName]: input as Tensor }),
        SESSION_RUN_TIMEOUT_MS,
        `RealESRGAN session run timed out after ${SESSION_RUN_TIMEOUT_MS}ms`,
      );
      const result = outputs[outputName];
      if (!result) throw new Error('RealESRGAN inference returned no output tensor.');
      return result.data as Float32Array;
    }

    private async drainFrame(claim: RealEsrganStagingClaim, frame: number): Promise<void> {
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
        readbackRgba8: this.readbackFormat === 'rgba8unorm',
        primed: this.firstResultLanded,
      });
      const useFastRgba = inputPlan === 'tight-rgba' || inputPlan === 'worker-rgba';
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
        const tightDirect = useFastRgba && this.readbackByteLength === 4 * pixels;
        readbackBytes = this.pool.acquire(this.readbackByteLength);
        inputRgbBuffer = useFastRgba ? null : this.pool.acquire(3 * pixels * 4);
        tightRgbaBuffer = useFastRgba && !tightDirect ? this.pool.acquire(4 * pixels) : null;
        drainStage = 'map';
        await Promise.race([
          claim.buffer.mapAsync(GPUMapMode.READ),
          new Promise<never>((_, reject) => setTimeout(() => reject(withRealEsrganCode(
            new Error(`RealESRGAN readback map timed out after ${MAP_ASYNC_TIMEOUT_MS}ms`),
            REALESRGAN_ERROR_CODES.PIPELINE_INFER_RETRY,
          )), MAP_ASYNC_TIMEOUT_MS)),
        ]);
        if (this.destroyed) return;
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
          tightRgba = unpackReadback(mapped, this.inferenceWidth, this.inferenceHeight, this.readbackFormat, new Uint8Array(tightRgbaBuffer));
        } else if (inputRgbBuffer) {
          inputRgb = new Float32Array(inputRgbBuffer);
          unpackReadbackToPlanarRgb(mapped, this.inferenceWidth, this.inferenceHeight, this.readbackFormat, inputRgb);
        } else {
          throw new Error('RealESRGAN drain has no input buffer for the active path.');
        }
        tUnpack = performance.now() - t1;

        drainStage = 'crop';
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
        const targetW = geometry.targetWidth;
        const targetH = geometry.targetHeight;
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

        drainStage = 'still';
        const hashBytes = inferRgba ?? (inferPlanar ? new Uint8Array(inferPlanar.buffer) : null);
        if (!hashBytes) throw new Error('RealESRGAN drain has no hashable inference input.');
        if (shouldHoldPresentedResult({
          stillTracker: this.stillTracker,
          hashBytes,
          geometryKey: stillframeGeometryKey(inferW, inferH, crop),
          firstResultLanded: this.firstResultLanded,
        })) {
          servedNative = this.lastServedNative;
          heldPresented = true;
          return;
        }
        drainStage = 'diag-prime';
        if (inputRgb) this.logInputColorDiag(inputRgb);
        if (inputRgb && !this.firstResultLanded && !this.destroyed) {
          try {
            this.writePrimeFrame(inputRgb, this.inferenceWidth, this.inferenceHeight);
          } catch (e) {
            console.warn('[RealESRGAN] CPU prime fallback failed', e);
          }
        }
        if (this.firstResultLanded && !this.destroyed
            && this.frameJobs.shouldStaleSkip(frame, STALE_SKIP_BEHIND)) {
          this.frameJobs.noteStaleSkipped();
          staleSkipped = true;
          return;
        }
        t1 = performance.now();

        drainStage = 'infer';
        const runnerPath = selectRunnerPath({
          runner: this.runner,
          modelUrl: this.modelAssets?.dynamicUrl ?? null,
          rgba: inferRgba,
          planar: inferPlanar,
          workerRgba,
        });
        if (runnerPath.kind === 'runner-rgba' || runnerPath.kind === 'worker-rgba' || runnerPath.kind === 'runner-planar') {
          inferUsedRunner = true;
          const modelAssets = this.modelAssets;
          if (!modelAssets) {
            throw new Error('RealESRGAN runner binding has no model assets.');
          }
          const frameModelUrl = modelAssets.urlForShape(inferW, inferH);
          let result: RealEsrganFrameResult;
          if (runnerPath.kind === 'runner-rgba') {
            result = await this.runNativeRgbaFrame(frameModelUrl, runnerPath.rgba, inferW, inferH, targetW, targetH);
          } else if (runnerPath.kind === 'worker-rgba') {
            const fp16Url = this.execution?.preferFloat16 ? modelAssets.fp16Url : null;
            result = await this.runWorkerRgbaFrame(frameModelUrl, fp16Url, runnerPath.rgba, inferW, inferH, targetW, targetH);
          } else {
            const fp16Url = this.execution?.preferFloat16 ? modelAssets.fp16Url : null;
            result = await this.runWorkerInference(frameModelUrl, fp16Url, runnerPath.planar, inferW, inferH, targetW, targetH);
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
          tKernel = performance.now() - t1;
          if (this.destroyed) return;
          t1 = performance.now();
          drainStage = 'present';
          if (this.frameJobs.claimPresentation(frame)) {
            if (result.tiles) {
              composeUsedGpu = cropActive
                ? this.writeCroppedComposedResult(result.tiles, crop)
                : this.writeComposedResult(result.tiles);
              servedNative = false;
            } else {
              if (cropActive) {
                this.presentCroppedResult(result.data, expW, expH, crop, targetW, targetH);
              } else {
                this.writeRgbaResult(result.data, result.width, result.height);
              }
              servedNative = runnerPath.kind === 'runner-rgba';
            }
            this.lastServedNative = servedNative;
            servedWorkerFp16 = result.precision === 'fp16';
            this.firstResultLanded = true;
          } else {
            this.frameJobs.notePresentedDropped();
          }
          tCompose = performance.now() - t1;
          this.logOutputColorDiag(result);
        } else if (runnerPath.kind === 'session') {
          const tiled = await inferTiledResults({
            inputRgb: runnerPath.planar,
            width: inferW,
            height: inferH,
            ...adaptiveRealEsrganTiling(inferW, inferH, DEFAULT_REALESRGAN_TILING),
            infer: (tileRgb, tileWidth, tileHeight) => this.runSessionInference(tileRgb, tileWidth, tileHeight),
          });
          tKernel = performance.now() - t1;
          if (this.destroyed) return;
          t1 = performance.now();
          drainStage = 'present';
          if (this.frameJobs.claimPresentation(frame)) {
            if (cropActive) {
              composeUsedGpu = this.writeCroppedComposedResult(tiled, crop);
            } else {
              composeUsedGpu = this.writeComposedResult(tiled);
            }
            servedNative = false;
            this.lastServedNative = false;
            this.firstResultLanded = true;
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
        this.handleInferenceError(error, drainStage);
      } finally {
        if (readbackBytes) this.pool.release(readbackBytes);
        if (inputRgbBuffer) this.pool.release(inputRgbBuffer);
        if (tightRgbaBuffer) this.pool.release(tightRgbaBuffer);
        if (cropPlanarBuffer) this.pool.release(cropPlanarBuffer);
        if (cropRgbaBuffer) this.pool.release(cropRgbaBuffer);
        if (!heldPresented && !staleSkipped) {
          this.recordPhaseSample(tCopy, tUnpack, tKernel, tCompose, tUpload, composeUsedGpu, inferUsedRunner, servedNative, servedWorkerFp16);
        }
      }
    }

    private noteSkip(reason: 'slot' | 'busy' | 'queue'): void {
      if (reason === 'slot') this.skippedNoSlot += 1;
      else if (reason === 'busy') this.skippedBusy += 1;
      else this.skippedQueue += 1;
      const total = this.skippedNoSlot + this.skippedBusy + this.skippedQueue;
      if (total - this.skipLogAt >= 60) {
        this.skipLogAt = total;
        console.info(
          `[RealESRGAN] skipping arrivals: ${total} total `
          + `(no-slot ${this.skippedNoSlot}, busy ${this.skippedBusy}, queue ${this.skippedQueue})`,
        );
      }
    }

    private logInputColorDiag(planarRgb: Float32Array): void {
      if (this.colorDiagDone || this.colorDiagOutputDone || this.destroyed) return;
      this.colorDiagDone = true;
      try {
        console.log(formatColorDiag('in', this.inferenceWidth, this.inferenceHeight,
          colorDiagStatsFromPlanar(planarRgb, this.inferenceWidth, this.inferenceHeight)));
      } catch (e) {
        console.warn('[RealESRGAN] colordiag input failed', e);
      }
    }

    private logOutputColorDiag(result: RealEsrganFrameResult): void {
      if (!this.colorDiagDone || this.colorDiagOutputDone) return;
      this.colorDiagOutputDone = true;
      try {
        console.log(formatColorDiag('out', result.width, result.height,
          colorDiagStatsFromRgba(result.data, result.width, result.height)));
      } catch (e) {
        console.warn('[RealESRGAN] colordiag output failed', e);
      }
    }

    private handleInferenceError(error: unknown, stage: string): void {
      if (this.destroyed) return;
      this.inferenceErrors += 1;
      const message = errorMessage(error);
      if (!this.contextLostReported && /context lost/i.test(message)) {
        this.contextLostReported = true;
        console.warn('[RealESRGAN] WebGPU context lost; requesting device recovery', error);
        this.onDeviceContextLost?.();
      } else {
        console.warn(formatRealEsrganError(REALESRGAN_ERROR_CODES.PIPELINE_INFER_RETRY,
          'inference failed; retrying on next frame'
          + ` at drain stage=${stage}` + errorStack(error)), error);
      }
      if (!this.fatalReported && !this.firstResultLanded
          && this.inferenceErrors >= FATAL_INFERENCE_FAILURES) {
        this.fatalReported = true;
        console.error(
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
      tCompose: number, tUpload: number,
      composeUsedGpu: boolean, inferUsedRunner: boolean, servedNative: boolean,
      servedWorkerFp16: boolean,
    ): void {
      const a = this.phaseAccumulator ?? {
        n: 0, c: 0, r: 0, k: 0, g: 0, m: 0, u: 0,
        runnerCount: 0, nativeCount: 0, workerFp16Count: 0, gpuComposeCount: 0,
      };
      a.n += 1;
      a.c += tCopy;
      a.r += tUnpack;
      a.k += tKernel;
      if (composeUsedGpu) {
        a.g += tCompose;
      } else {
        a.m += tCompose;
        a.u += tUpload;
      }
      if (inferUsedRunner) a.runnerCount += 1;
      if (servedNative) a.nativeCount += 1;
      if (servedWorkerFp16) a.workerFp16Count += 1;
      if (composeUsedGpu) a.gpuComposeCount += 1;
      this.phaseAccumulator = a;
    }

    public getPhaseStats(): RealEsrganPhaseStats | null {
      const a = this.phaseAccumulator;
      if (!a || a.n === 0) return null;
      const runnerServed = a.runnerCount * 2 >= a.n;
      const workerFp16Served = a.runnerCount > 0 && a.workerFp16Count * 2 >= a.runnerCount;
      const precision: RealEsrganPrecision = runnerServed
        ? (workerFp16Served ? 'fp16' : 'fp32')
        : (this.execution?.preferInt8 ? 'int8' : 'fp32');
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
        () => this.destroyComposer(),
        () => this.downscaleTexture?.destroy(),
        () => this.stagingSlots.destroy(),
        () => this.outputTexture.destroy(),
        () => this.pool.clear(),
      ];
      for (const release of releases) {
        try {
          release();
        } catch (error) {
          console.warn('[RealESRGAN] Pipeline cleanup failed:', error);
        }
      }
    }

    public getSkippedFrames(): number {
      return this.frameJobs.skippedFrames + this.frameJobs.presentedDropped + this.frameJobs.staleSkippedFrames;
    }
  };
}

