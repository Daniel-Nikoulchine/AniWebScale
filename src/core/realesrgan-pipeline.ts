import type { InferenceSession } from 'onnxruntime-web';
import type { RealEsrganPhaseStats, RealEsrganPrecision } from '../types';
import { RealEsrganBufferPool } from '../shared/realesrgan-buffer-pool';
import { RealEsrganFrameScheduler } from '../shared/realesrgan-pacing';
import { planReadback, type ReadbackFormat } from '../shared/realesrgan-readback';
import { LetterboxTracker } from '../shared/realesrgan-letterbox';
import { StillframeTracker } from '../shared/realesrgan-stillframe';
import {
  colorDiagStatsFromPlanar,
  colorDiagStatsFromRgba,
  formatColorDiag,
} from '../shared/realesrgan-color-diagnostic';
import { formatRealEsrganError, REALESRGAN_ERROR_CODES } from '../shared/realesrgan-error-codes';
import { RealEsrganGpuComposer } from './realesrgan-compose';
import { RealEsrganOutputWriter, FATAL_INFERENCE_FAILURES } from './realesrgan-output-writer';
import { RealEsrganStagingSlots, type RealEsrganStagingClaim } from './realesrgan-staging-slots';
import type { RealEsrganInferenceRunner, RealEsrganFrameResult } from './realesrgan-worker-client';
import type { RealEsrganModelAssets } from './realesrgan-model-assets';
import { RealEsrganFrameJobRunner } from './realesrgan-frame-job';
import type { RealEsrganExecutionConfig } from './realesrgan-session';
import { RealEsrganRunnerGuard } from './realesrgan-runner-guard';
import { RealEsrganInferenceCoordinator } from './realesrgan-inference-coordinator';
import { RealEsrganDrainProcessor } from './realesrgan-drain-processor';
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
    if (typeof stack === 'string' && stack) return `\n${stack}`;
  } catch { void 0; }
  return '';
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
    private inference!: RealEsrganInferenceCoordinator;
    private drainProcessor!: RealEsrganDrainProcessor;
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
    private readonly outputWriter: RealEsrganOutputWriter;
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
        await this.inference.ensureFallbackSession();
      },
    });
    private frameCounter = 0;
    private inferenceErrors = 0;
    private readonly cropTracker = new LetterboxTracker();
    private skippedNoSlot = 0;
    private skippedBusy = 0;
    private skippedQueue = 0;
    private skipLogAt = 0;
    private presentedDropped = 0;
    private staleSkippedFrames = 0;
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
      this.outputWriter = new RealEsrganOutputWriter({
        device: this.device,
        outputTexture: this.outputTexture,
        outputWidth: this.outputWidth,
        outputHeight: this.outputHeight,
        inputWidth: this.inputWidth,
        inputHeight: this.inputHeight,
        inferenceWidth: this.inferenceWidth,
        inferenceHeight: this.inferenceHeight,
        pool: this.pool,
        primePipeline: this.primePipeline,
        primeBindGroup: this.primeBindGroup,
        isDestroyed: () => this.destroyed,
        isFirstResultLanded: () => this.firstResultLanded,
        notePresentedDropped: () => { this.presentedDropped += 1; },
      }, gpuComposer);
      this.runner = binding?.runner ?? null;
      this.modelAssets = binding?.modelAssets ?? null;
      this.onRunnerDead = binding?.onRunnerDead ?? null;
      this.inference = new RealEsrganInferenceCoordinator({
        getRunner: () => this.runner,
        guardInference: task => this.runnerGuard.guard(task),
        inferenceWidth: this.inferenceWidth,
        inferenceHeight: this.inferenceHeight,
      }, getSession);
      const maxFrameDim = this.runner?.maxFrameDim;
      if (maxFrameDim !== undefined
        && (this.inferenceWidth > maxFrameDim || this.inferenceHeight > maxFrameDim)) {
        console.warn(`[RealESRGAN] inference ${this.inferenceWidth}x${this.inferenceHeight} exceeds the runner limit ${maxFrameDim}; this video uses the main-thread session.`);
        this.runner = null;
      }
      if (!this.runner && getSession) {
        void this.inference.ensureFallbackSession().then(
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
      this.drainProcessor = new RealEsrganDrainProcessor({
        readbackFormat: this.readbackFormat,
        readbackByteLength: this.readbackByteLength,
        inferenceWidth: this.inferenceWidth,
        inferenceHeight: this.inferenceHeight,
        transportTargetWidth: this.transportTargetWidth,
        transportTargetHeight: this.transportTargetHeight,
        pool: this.pool,
        cropTracker: this.cropTracker,
        stillTracker: this.stillTracker,
        outputWriter: this.outputWriter,
        modelAssets: this.modelAssets,
        execution: this.execution,
        tiling: DEFAULT_REALESRGAN_TILING,
        getRunner: () => this.runner,
        isDestroyed: () => this.destroyed,
        isFirstResultLanded: () => this.firstResultLanded,
        markFirstResultLanded: () => { this.firstResultLanded = true; },
        shouldStaleSkip: (frame, threshold) => this.frameJobs.shouldStaleSkip(frame, threshold),
        claimPresentation: frame => this.frameJobs.claimPresentation(frame),
        notePresentedDropped: () => { this.presentedDropped += 1; },
        noteStaleSkipped: () => { this.staleSkippedFrames += 1; },
        releaseStagingClaim: claim => { this.stagingSlots.release(claim); },
        recordPhaseSample: (tCopy, tUnpack, tKernel, tCompose, tUpload, composeUsedGpu, inferUsedRunner, servedNative, servedWorkerFp16) => {
          this.recordPhaseSample(tCopy, tUnpack, tKernel, tCompose, tUpload, composeUsedGpu, inferUsedRunner, servedNative, servedWorkerFp16);
        },
        logInputColorDiag: planar => { this.logInputColorDiag(planar); },
        logOutputColorDiag: result => { this.logOutputColorDiag(result); },
        handleInferenceError: (error, stage) => { this.handleInferenceError(error, stage); },
      }, this.inference);
    }

    public pass(encoder: GPUCommandEncoder): void {
      if (this.destroyed) return;
      this.frameCounter += 1;
      const frame = this.frameCounter;
      this.outputWriter.primeOutputTexture(encoder, this.frameCounter);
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
        const submitted = this.frameJobs.submit({
          frame,
          capture: async () => claim,
          infer: claim => this.drainProcessor.drain(claim, frame),
        }, this.inferenceDepth());
        if (!submitted) {
          this.stagingSlots.release(claim);
          this.noteSkip('busy');
        }
      }).catch(() => {
        this.stagingSlots.release(claim);
        this.frameJobs.noteSkipped(frame);
        this.noteSkip('queue');
      });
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
      this.presentedDropped = 0;
      const releases: Array<() => void> = [
        () => this.outputWriter.destroy(),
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
      return this.frameJobs.skippedFrames + this.presentedDropped + this.staleSkippedFrames;
    }
  };
}

