import type { Dimensions, EnhancementEffect, RenderStats, RealEsrganPhaseStats } from '../types';
import {
  scheduleEffectsForTarget,
  scheduledEffectPipelineKey,
} from '../shared/effect-scheduling';
import {
  createAnime4KShaderDevice,
  discardPendingAnime4KConvs,
  encodeAnime4KPass,
  flushAnime4KPasses,
  prepareAnime4KConvs,
} from '../shared/wgsl-rewrite';
import { RendererGpuFaultError, RendererInitializationError, RendererRuntimeError } from './errors';
import { loadPipelineConstructor } from './pipeline-loader';
import type { Anime4KPipeline } from './pipeline-types';
import {
  pipelineAfterSubmit,
  pipelineDestroy,
  pipelineOutputDimensions,
} from './pipeline-types';
import { FrameStatsRecorder } from './frame-stats';
import { RendererPresenter } from './renderer-presenter';
import { DeviceRecoveryBudget } from '../shared/device-recovery-budget';
import { waitForVideoMetadata } from '../shared/wait-for-video-metadata';
import { log } from '../utils/logger';

import {
  isHighBitVideoFrameFormat,
  logAdapterInfo as logAdapterInfoImpl,
} from './renderer-device';

interface RendererGpuProvider {
  requestAdapter(options?: GPURequestAdapterOptions): Promise<GPUAdapter | null>;
  getPreferredCanvasFormat?(): GPUTextureFormat;
  requestDevice?(adapter: GPUAdapter, descriptor?: GPUDeviceDescriptor): Promise<GPUDevice>;
  createVideoFrame?(video: HTMLVideoElement): VideoFrame;
}

export interface RendererOptions {
  video: HTMLVideoElement;
  canvas: HTMLCanvasElement;
  effects: EnhancementEffect[];
  targetDimensions: Dimensions;
  gpu?: RendererGpuProvider;
  onError?: (error: Error) => void;
  onFirstFrameRendered?: (source: HTMLVideoElement) => void;
  onStats?: (stats: RenderStats) => void;
  shouldSampleStats?: () => boolean;
}

const GPU_STATS_SAMPLE_INTERVAL_MS = 500;

export class Renderer {
  private video: HTMLVideoElement;
  private readonly canvas: HTMLCanvasElement;
  private effects: EnhancementEffect[];
  private targetDimensions: Dimensions;
  private readonly onError?: ((error: Error) => void) | undefined;
  private readonly onFirstFrameRendered?: ((source: HTMLVideoElement) => void) | undefined;
  private readonly onStats?: RendererOptions['onStats'];
  private readonly shouldSampleStats: () => boolean;

  private device!: GPUDevice;
  private anime4kDevice!: GPUDevice;
  private readonly gpu: RendererGpuProvider;
  private context!: GPUCanvasContext;
  private format!: GPUTextureFormat;
  private videoFrameTexture!: GPUTexture;
  private pipelines: Anime4KPipeline[] = [];
  private finalTexture!: GPUTexture;
  private presenterInstance: RendererPresenter | null = null;
  private pipelineTextures = new Set<GPUTexture>();
  private buildingPipelineTextures: Set<GPUTexture> | null = null;
  private pipelineEffectKey = '';

  private destroyed = false;
  private frameCallbackId: number | null = null;
  private frameCompletion: Promise<void> | null = null;
  private gpuSampleInFlight = false;
  private lastGpuSampleAt = 0;
  private videoSourceRevision = 0;
  private sourceTextureFormat: GPUTextureFormat = 'rgba8unorm';
  private sourceDepthChecked = false;
  private sourceFormatStale = false;
  private videoFrameHandler: VideoFrameRequestCallback;
  private frameProcessing = false;
  private pendingFrame = false;
  private latestMetadata: VideoFrameCallbackMetadata | null = null;
  private useImageBitmap = false;
  private bitmapFrames = 0;
  private firstFrameRendered = false;
  private rebuilding = false;
  private deviceGeneration = 0;
  private lastRecoveredGeneration = -1;
  private readonly recoveryBudget = new DeviceRecoveryBudget();
  private pipelinesUnverified = false;
  private stateUpdateChain: Promise<void> = Promise.resolve();
  private cleanupScheduled = false;

  private lastCallbackMediaTime: number | null = null;
  private frameStats: FrameStatsRecorder | null = null;

  private get statsRecorder(): FrameStatsRecorder {
    return this.frameStats ??= new FrameStatsRecorder({
      pipelines: () => this.pipelines,
      finalTexture: () => this.finalTexture,
      onStats: () => this.onStats,
      phaseStats: () => this.collectRealesrganPhaseStats(),
      skippedFrames: () => this.collectRealesrganSkipped(),
    });
  }

  private get presenter(): RendererPresenter {
    return this.presenterInstance ??= new RendererPresenter({
      device: () => this.device,
      context: () => this.context,
      format: () => this.format,
    });
  }

  private get droppedFrames(): number {
    return this.statsRecorder.droppedFrames;
  }

  private set droppedFrames(value: number) {
    this.statsRecorder.droppedFrames = value;
  }

  private get frameBudgetMs(): number {
    return this.statsRecorder.frameBudgetMs;
  }

  private set frameBudgetMs(value: number) {
    this.statsRecorder.frameBudgetMs = value;
  }

  private constructor(options: RendererOptions) {
    this.video = options.video;
    this.canvas = options.canvas;
    this.effects = options.effects;
    this.targetDimensions = options.targetDimensions;
    this.gpu = options.gpu ?? navigator.gpu;
    this.onError = options.onError;
    this.onFirstFrameRendered = options.onFirstFrameRendered;
    this.onStats = options.onStats;
    this.shouldSampleStats = options.shouldSampleStats ?? (() => true);
    this.videoFrameHandler = this.createVideoFrameHandler(this.video, this.videoSourceRevision);
  }

  public static async create(options: RendererOptions): Promise<Renderer> {
    const renderer = new Renderer(options);
    try {
      await renderer.initialize();
      return renderer;
    } catch (error) {
      renderer.destroy();
      if (error instanceof RendererInitializationError || error instanceof RendererGpuFaultError) throw error;
      throw new RendererInitializationError(
        error instanceof Error ? error.message : 'WebGPU renderer initialization failed.',
        { cause: error as Error },
      );
    }
  }

  private async initialize(): Promise<void> {
    if (!this.gpu) throw new RendererInitializationError('WebGPU is not available in this browser.');
    await waitForVideoMetadata(this.video);

    await this.createDevice();
    this.context = this.canvas.getContext('webgpu') as unknown as GPUCanvasContext;
    if (!this.context) throw new RendererInitializationError('Could not create a WebGPU canvas context.');
    this.format = this.gpu.getPreferredCanvasFormat?.()
      ?? 'bgra8unorm';
    this.configureContext();
    this.createSourceTexture();
    await this.initializePresentation();
    await this.commitPipelineGeneration();
    await this.processFrame();
    this.startFrameCallbacks();
  }

  private async createDevice(): Promise<void> {
    this.deviceGeneration += 1;
    let adapter: GPUAdapter | null;
    try {
      adapter = await this.gpu.requestAdapter({ powerPreference: 'high-performance' });
    } catch (error) {
      throw new RendererInitializationError(
        'WebGPU could not request an adapter. Use the Auto or Native backend when browser hardware acceleration is disabled.',
        { cause: error as Error },
      );
    }
    if (!adapter) {
      throw new RendererInitializationError(
        'No WebGPU adapter was found. Use the Auto or Native backend when browser hardware acceleration is disabled.',
      );
    }

    try {
      const requiredFeatures: GPUFeatureName[] = [];
      if (adapter.features?.has('shader-f16')) requiredFeatures.push('shader-f16');
      const descriptor = requiredFeatures.length > 0 ? { requiredFeatures } : undefined;
      this.device = this.gpu.requestDevice
        ? await this.gpu.requestDevice(adapter, descriptor)
        : await adapter.requestDevice(descriptor);
    } catch (error) {
      throw new RendererInitializationError(
        'WebGPU could not create a device. Use the Auto or Native backend when browser hardware acceleration is disabled.',
        { cause: error as Error },
      );
    }
    this.logAdapterInfo(adapter);
    this.finishDeviceSetup();
  }

  private logAdapterInfo(adapter: GPUAdapter): void {
    logAdapterInfoImpl(adapter);
  }

  private finishDeviceSetup(): void {
    this.anime4kDevice = createAnime4KShaderDevice(this.device, texture => {
      this.buildingPipelineTextures?.add(texture);
    });
    this.useImageBitmap = false;
    this.device.addEventListener('uncapturederror', (event: GPUUncapturedErrorEvent) => {
      log.warn('[Anime4K] WebGPU uncaptured error:', ((event as unknown as { error: unknown }).error as Error)?.message ?? String((event as unknown as { error: unknown }).error));
    });
    void this.device.lost.then(info => {
      if (!this.destroyed && info.reason !== 'destroyed') {
        const generation = this.deviceGeneration;
        void this.enqueueStateUpdate(() => this.recoverDevice(info.message, generation));
      }
    });
  }

  private configureContext(): void {
    this.context.configure({
      device: this.device,
      format: this.format,
      alphaMode: 'opaque',
    });
  }

  private createSourceTexture(): void {
    try {
      this.videoFrameTexture?.destroy();
    } catch (error) { log.debug('[Renderer] Previous source texture destroy failed', error); }
    this.videoFrameTexture = this.device.createTexture({
      label: 'Anime4K video frame',
      size: [Math.max(1, this.video.videoWidth), Math.max(1, this.video.videoHeight), 1],
      format: this.sourceTextureFormat,
      usage: GPUTextureUsage.TEXTURE_BINDING
        | GPUTextureUsage.COPY_DST
        | GPUTextureUsage.COPY_SRC
        | GPUTextureUsage.RENDER_ATTACHMENT,
    });
    this.sourceFormatStale = false;
  }

  private detectSourceTextureFormat(): Promise<GPUTextureFormat> {
    if (this.video.readyState < this.video.HAVE_CURRENT_DATA) return Promise.resolve(this.sourceTextureFormat);
    try {
      const frame = this.gpu.createVideoFrame
        ? this.gpu.createVideoFrame(this.video)
        : new VideoFrame(this.video);
      try {
        return Promise.resolve(isHighBitVideoFrameFormat(frame.format) ? 'rgba16float' : 'rgba8unorm');
      } finally {
        frame.close();
      }
    } catch {
      return Promise.resolve('rgba8unorm');
    }
  }

  private probeSourceTextureFormat(): void {
    if (this.sourceDepthChecked) return;
    this.sourceDepthChecked = true;
    const probedVideo = this.video;
    void this.detectSourceTextureFormat().then(format => {
      if (this.destroyed || this.video !== probedVideo || format === this.videoFrameTexture.format) return;
      this.sourceTextureFormat = format;
      this.sourceFormatStale = true;
    }, () => undefined);
  }

  private async buildPipelines(): Promise<void> {
    const scheduled = scheduleEffectsForTarget(
      this.effects,
      { width: this.video.videoWidth, height: this.video.videoHeight },
      this.targetDimensions,
    );
    const pipelines: Anime4KPipeline[] = [];
    const pipelineTextures = new Set<GPUTexture>();
    let currentTexture = this.videoFrameTexture;
    let width = this.video.videoWidth;
    let height = this.video.videoHeight;

    this.buildingPipelineTextures = pipelineTextures;
    try {
      const constructors = await Promise.all(scheduled.effects.map(effect =>
        loadPipelineConstructor(effect.className, this.device)));
      for (let index = 0; index < scheduled.effects.length; index += 1) {
        const effect = scheduled.effects[index]!;
        if (this.destroyed) throw new Error('Renderer was destroyed while compiling enhancement shaders.');
        const Constructor = constructors[index];
        if (!Constructor) {
          throw new RendererInitializationError(`Exact WebGPU kernel ${effect.className} is unavailable.`);
        }
        const pipeline = new Constructor({
          device: this.anime4kDevice,
          inputTexture: currentTexture,
          nativeDimensions: { width, height },
          targetDimensions: this.targetDimensions,
          params: effect.params,
          onDeviceContextLost: () => {
            const generation = this.deviceGeneration;
            void this.enqueueStateUpdate(() => this.recoverDevice('RealESRGAN reported a WebGPU context loss', generation));
          },
          onFatalInferenceFailure: () => {
            this.onError?.(new RendererRuntimeError(
              'RealESRGAN inference repeatedly failed without producing a frame.',
            ));
          },
        });
        pipelines.push(pipeline);
        currentTexture = pipeline.getOutputTexture();
        const out = pipelineOutputDimensions(pipeline);
        if (out) {
          width = out.width;
          height = out.height;
        } else {
          width *= effect.upscaleFactor ?? 1;
          height *= effect.upscaleFactor ?? 1;
        }
      }
      await Promise.all([
        prepareAnime4KConvs(this.anime4kDevice),
        ...pipelines.map(pipeline => pipeline.prepare?.()),
      ]);
      if (this.destroyed) throw new Error('Renderer was destroyed while compiling enhancement shaders.');
    } catch (error) {
      discardPendingAnime4KConvs(this.anime4kDevice);
      this.destroyPipelineTextures(pipelineTextures);
      throw error;
    } finally {
      this.buildingPipelineTextures = null;
    }

    this.pipelines.forEach(pipeline => {
      try {
        pipelineDestroy(pipeline);
      } catch (error) { log.debug('[Renderer] Pipeline destroy failed', error); }
    });
    this.destroyPipelineTextures(this.pipelineTextures);
    this.pipelineTextures = pipelineTextures;
    this.pipelines = pipelines;
    this.finalTexture = currentTexture;
    this.pipelineEffectKey = scheduledEffectPipelineKey(
      this.effects,
      { width: this.video.videoWidth, height: this.video.videoHeight },
      this.targetDimensions,
    );
  }

  private destroyPipelineTextures(textures: Set<GPUTexture>): void {
    for (const texture of textures) {
      try {
        texture.destroy();
      } catch (error) { log.debug('[Renderer] Pipeline texture destroy failed', error); }
    }
    textures.clear();
  }

  private isSecurityError(error: unknown): boolean {
    return error instanceof DOMException && error.name === 'SecurityError'
      || error instanceof Error && (
        error.name === 'SecurityError'
        || /cross-origin|tainted|protected content/i.test(error.message)
      );
  }

  private copyCurrentVideoFrame(): Promise<void> | undefined {
    const size: GPUExtent3D = [this.video.videoWidth, this.video.videoHeight, 1];
    if (this.useImageBitmap && ++this.bitmapFrames % 60 !== 0) {
      return this.copyVideoViaBitmap(size);
    }

    try {
      this.device.queue.copyExternalImageToTexture({ source: this.video }, { texture: this.videoFrameTexture }, size);
      this.useImageBitmap = false;
      return undefined;
    } catch (error) {
      if (this.isSecurityError(error)) throw error;
      return this.copyVideoViaBitmap(size);
    }
  }

  private async copyVideoViaBitmap(size: GPUExtent3D): Promise<void> {
    const bitmap = await createImageBitmap(this.video);
    try {
      this.device.queue.copyExternalImageToTexture({ source: bitmap }, { texture: this.videoFrameTexture }, size);
      this.useImageBitmap = true;
    } finally {
      bitmap.close();
    }
  }

  private isSourceTextureStale(): boolean {
    return this.video.videoWidth !== this.videoFrameTexture.width
      || this.video.videoHeight !== this.videoFrameTexture.height
      || this.sourceFormatStale;
  }

  private async processFrame(): Promise<boolean> {
    if (this.destroyed || this.rebuilding || this.video.readyState < this.video.HAVE_CURRENT_DATA) return false;
    if (this.isSourceTextureStale()) {
      await this.rebuildForSourceResize();
      if (this.destroyed || this.isSourceTextureStale()
          || this.video.readyState < this.video.HAVE_CURRENT_DATA) return false;
    }

    const started = performance.now();
    const pendingCopy = this.copyCurrentVideoFrame();
    if (pendingCopy) await pendingCopy;
    if (this.destroyed) return false;
    const verification = this.pipelinesUnverified ? this.submitVerifiedFrame() : null;
    const submitted = verification ? verification.submitted : this.submitFrame();
    if (!submitted) this.droppedFrames += 1;
    this.runAfterSubmit();
    if (!submitted) return false;
    this.statsRecorder.recordSubmission(performance.now() - started);
    if (verification) {
      const fault = await verification.fault;
      if (this.destroyed) return false;
      if (fault) throw new RendererGpuFaultError(`WebGPU could not render the enhanced frame: ${fault.message}`);
    }
    this.sampleFrameCompletion(started);
    return true;
  }

  private submitFrame(): boolean {
    let encoder: GPUCommandEncoder;
    try {
      encoder = this.device.createCommandEncoder({ label: 'Anime4K frame' });
      this.pipelines.forEach(pipeline => encodeAnime4KPass(pipeline, encoder, true));
      flushAnime4KPasses(encoder);
      this.encodePresentation(encoder);
    } catch (error) {
      try { flushAnime4KPasses(encoder!); } catch { void 0; }
      if (this.isSecurityError(error)) throw error;
      return false;
    }
    try {
      this.device.queue.submit([encoder.finish()]);
    } catch (error) {
      if (this.isSecurityError(error)) throw error;
      return false;
    }
    return true;
  }

  private submitVerifiedFrame(): { submitted: boolean; fault: Promise<GPUError | null> } {
    const device = this.device;
    device.pushErrorScope('out-of-memory');
    device.pushErrorScope('validation');
    const closeScopes = (): Promise<GPUError | null> =>
      Promise.all([device.popErrorScope(), device.popErrorScope()])
        .then(([validation, outOfMemory]) => outOfMemory ?? validation, () => null);
    try {
      const submitted = this.submitFrame();
      if (submitted) this.pipelinesUnverified = false;
      return { submitted, fault: closeScopes() };
    } catch (error) {
      void closeScopes();
      throw error;
    }
  }

  private sampleFrameCompletion(started: number): void {
    const needsFirstFrame = !this.firstFrameRendered;
    const sampleDue = needsFirstFrame || (this.shouldSampleStats()
      && !this.gpuSampleInFlight
      && performance.now() - this.lastGpuSampleAt >= GPU_STATS_SAMPLE_INTERVAL_MS);
    if (!sampleDue) return;
    this.gpuSampleInFlight = true;
    this.lastGpuSampleAt = performance.now();
    this.frameCompletion = this.device.queue.onSubmittedWorkDone().then(() => {
      this.gpuSampleInFlight = false;
      try {
        if (this.destroyed) return;
        this.recordStats(performance.now() - started);
        if (!this.firstFrameRendered) {
          this.firstFrameRendered = true;
          this.onFirstFrameRendered?.(this.video);
          this.probeSourceTextureFormat();
        }
      } catch (error) {
        log.warn('[Anime4K] Frame completion callback failed:', error);
      }
    }, () => {
      this.gpuSampleInFlight = false;
    });
  }

  private recordStats(renderMs: number): void {
    this.statsRecorder.recordGpuCompletion(renderMs);
  }

  private runAfterSubmit(): void {
    this.pipelines.forEach(pipeline => pipelineAfterSubmit(pipeline));
  }

  private collectRealesrganPhaseStats(): RealEsrganPhaseStats | null {
    return this.statsRecorder.collectRealesrganPhaseStats();
  }

  private collectRealesrganSkipped(): number {
    return this.statsRecorder.collectRealesrganSkipped();
  }

  private startFrameCallbacks(): void {
    if (this.destroyed || this.frameCallbackId !== null) return;
    this.frameCallbackId = this.video.requestVideoFrameCallback(this.videoFrameHandler);
  }

  private stopFrameCallbacks(): void {
    if (this.frameCallbackId !== null) {
      this.video.cancelVideoFrameCallback(this.frameCallbackId);
      this.frameCallbackId = null;
    }
    this.pendingFrame = false;
    this.latestMetadata = null;
  }

  private createVideoFrameHandler(
    source: HTMLVideoElement,
    revision: number,
  ): VideoFrameRequestCallback {
    return (now, metadata) => this.handleVideoFrame(source, revision, now, metadata);
  }

  private handleVideoFrame(
    source: HTMLVideoElement,
    revision: number,
    _now: DOMHighResTimeStamp,
    metadata: VideoFrameCallbackMetadata,
  ): void {
    if (this.destroyed || revision !== this.videoSourceRevision || source !== this.video) return;
    this.frameCallbackId = null;
    this.startFrameCallbacks();
    if (this.lastCallbackMediaTime !== null && metadata.mediaTime > this.lastCallbackMediaTime) {
      const interval = (metadata.mediaTime - this.lastCallbackMediaTime) * 1000;
      if (interval <= 200) this.frameBudgetMs = Math.min(100, Math.max(8, interval));
    }
    this.lastCallbackMediaTime = metadata.mediaTime;
    if (this.frameProcessing || this.rebuilding) {
      if (this.pendingFrame) this.droppedFrames += 1;
      this.pendingFrame = true;
      this.latestMetadata = metadata;
      return;
    }
    void this.drainFrames(metadata);
  }

  private async drainFrames(initial: VideoFrameCallbackMetadata): Promise<void> {
    this.frameProcessing = true;
    let metadata: VideoFrameCallbackMetadata | null = initial;
    try {
      while (metadata && !this.destroyed) {
        this.pendingFrame = false;
        this.latestMetadata = null;
        await this.processFrame();
        metadata = this.pendingFrame ? this.latestMetadata : null;
      }
    } catch (error) {
      if (this.destroyed) return;
      const runtimeError = new RendererRuntimeError(
        error instanceof Error ? `Frame import or rendering failed: ${error.message}` : 'Frame rendering failed.',
        { cause: error as Error },
      );
      this.stopFrameCallbacks();
      this.onError?.(runtimeError);
    } finally {
      this.frameProcessing = false;
    }
  }

  private async renderCurrentFrame(): Promise<void> {
    this.frameProcessing = true;
    try {
      await this.processFrame();
    } finally {
      this.frameProcessing = false;
    }
    const followUpMetadata = this.takePendingFrame();
    if (followUpMetadata && !this.destroyed) await this.drainFrames(followUpMetadata);
  }

  private takePendingFrame(): VideoFrameCallbackMetadata | null {
    if (!this.pendingFrame || !this.latestMetadata) return null;
    const metadata = this.latestMetadata;
    this.pendingFrame = false;
    this.latestMetadata = null;
    return metadata;
  }

  private async waitForCondition(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
    const start = Date.now();
    while (predicate()) {
      if (Date.now() - start > timeoutMs) return;
      await new Promise<void>(resolve => setTimeout(resolve, 0));
    }
  }

  private async waitForFrameIdle(): Promise<void> {
    return this.waitForCondition(() => this.frameProcessing);
  }

  private async waitForIdle(): Promise<void> {
    return this.waitForCondition(() => this.frameProcessing || this.rebuilding);
  }

  private async waitForQueueIdle(timeoutMs = 5_000): Promise<void> {
    try {
      await Promise.race([
        this.device.queue.onSubmittedWorkDone(),
        new Promise<void>(resolve => setTimeout(resolve, timeoutMs)),
      ]);
    } catch (error) { log.debug('[Renderer] Queue idle wait failed', error); }
  }

  private enqueueStateUpdate(operation: () => Promise<void>): Promise<void> {
    const result = this.stateUpdateChain.then(operation, operation);
    this.stateUpdateChain = result.catch(() => undefined);
    return result;
  }

  private async initializePresentation(): Promise<void> {
    return this.presenter.initialize();
  }

  private attachPresentationTexture(finalTexture: GPUTexture): void {
    this.presenter.attachTexture(finalTexture);
  }

  private encodePresentation(encoder: GPUCommandEncoder): void {
    this.presenter.encode(encoder);
  }

  private destroyPresentation(): void {
    this.presenter.destroy();
  }

  private async commitPipelineGeneration(onGenerationBuilt?: () => void): Promise<void> {
    await this.buildPipelines();
    this.pipelinesUnverified = true;
    onGenerationBuilt?.();
    this.attachPresentationTexture(this.finalTexture);
  }

  private async rebuildForSourceResize(): Promise<void> {
    if (this.rebuilding || this.destroyed) return;
    this.rebuilding = true;
    try {
      await this.waitForQueueIdle();
      if (this.destroyed) return;
      this.sourceTextureFormat = await this.detectSourceTextureFormat();
      if (this.destroyed) return;
      this.createSourceTexture();
      await this.commitPipelineGeneration();
    } finally {
      this.rebuilding = false;
    }
  }

  public updateConfiguration(options: {
    effects: EnhancementEffect[];
    targetDimensions: Dimensions;
  }): Promise<void> {
    return this.enqueueStateUpdate(() => this.applyConfiguration(options));
  }

  private async pauseFrameWork(): Promise<boolean> {
    this.stopFrameCallbacks();
    await this.waitForFrameIdle();
    return !this.destroyed;
  }

  private configurationDiff(options: {
    effects: EnhancementEffect[];
    targetDimensions: Dimensions;
  }): { isUnchanged: boolean; needsPipelineRebuild: boolean } {
    const nextPipelineEffectKey = scheduledEffectPipelineKey(
      options.effects,
      { width: this.video.videoWidth, height: this.video.videoHeight },
      options.targetDimensions,
    );
    const needsPipelineRebuild = nextPipelineEffectKey !== this.pipelineEffectKey
      || this.pipelines.some(pipeline => pipeline.matchesTarget?.(options.targetDimensions) === false);
    const dimensionsChanged = this.targetDimensions.width !== options.targetDimensions.width
      || this.targetDimensions.height !== options.targetDimensions.height;
    return {
      isUnchanged: !needsPipelineRebuild && !dimensionsChanged,
      needsPipelineRebuild,
    };
  }

  private async applyConfiguration(options: {
    effects: EnhancementEffect[];
    targetDimensions: Dimensions;
  }): Promise<void> {
    if (this.destroyed) return;
    await this.waitForIdle();
    if (this.destroyed) return;
    const diff = this.configurationDiff(options);
    if (diff.isUnchanged) return;

    this.rebuilding = true;
    if (!await this.pauseFrameWork()) {
      this.rebuilding = false;
      return;
    }
    const previousEffects = this.effects;
    const previousTargetDimensions = this.targetDimensions;
    let gpuStateChanged = false;
    let configurationCommitted = false;
    let postConfigurationError: RendererRuntimeError | null = null;
    try {
      this.effects = options.effects;
      this.targetDimensions = options.targetDimensions;
      if (diff.needsPipelineRebuild) {
        await this.waitForQueueIdle();
        await this.commitPipelineGeneration(() => { gpuStateChanged = true; });
      }
      this.canvas.width = options.targetDimensions.width;
      this.canvas.height = options.targetDimensions.height;
      configurationCommitted = true;
    } catch (error) {
      this.effects = previousEffects;
      this.targetDimensions = previousTargetDimensions;
      if (gpuStateChanged) this.destroy();
      throw error;
    } finally {
      this.rebuilding = false;
      const pendingMetadata = this.takePendingFrame();
      if (configurationCommitted && !this.destroyed) {
        this.firstFrameRendered = false;
        if (pendingMetadata) {
          await this.drainFrames(pendingMetadata);
        } else {
          try {
            await this.renderCurrentFrame();
          } catch (error) {
            this.destroy();
            postConfigurationError = new RendererRuntimeError('Rendering the updated configuration failed.', {
              cause: error as Error,
            });
          }
        }
      } else if (pendingMetadata && !this.destroyed) {
        await this.drainFrames(pendingMetadata);
      }
      this.startFrameCallbacks();
    }
    if (postConfigurationError) throw postConfigurationError;
  }

  public get realesrganCapLimit() {
    return this.pipelines.find(pipeline => pipeline.realesrganCapLimit != null)?.realesrganCapLimit ?? null;
  }

  public isDestroyed(): boolean {
    return this.destroyed;
  }

  public hasRenderedCurrentSource(): boolean {
    return this.firstFrameRendered;
  }

  public updateVideoSource(newVideo: HTMLVideoElement): Promise<void> {
    return this.enqueueStateUpdate(() => this.applyVideoSource(newVideo));
  }

  private async applyVideoSource(newVideo: HTMLVideoElement): Promise<void> {
    if (this.destroyed) return;
    await this.waitForIdle();
    if (this.destroyed) return;
    this.videoSourceRevision += 1;
    this.rebuilding = true;
    try {
      if (!await this.pauseFrameWork()) return;
      this.video = newVideo;
      this.videoFrameHandler = this.createVideoFrameHandler(this.video, this.videoSourceRevision);
        this.useImageBitmap = false;
      this.firstFrameRendered = false;
      this.sourceDepthChecked = false;
      this.lastCallbackMediaTime = null;
      this.frameBudgetMs = 1000 / 24;
      if (this.video.readyState >= this.video.HAVE_METADATA
          && (this.video.videoWidth !== this.videoFrameTexture.width
            || this.video.videoHeight !== this.videoFrameTexture.height)) {
        this.rebuilding = false;
        await this.rebuildForSourceResize();
      } else {
        this.rebuilding = false;
      }
      await this.processFrame();
    } finally {
      this.rebuilding = false;
    }
    this.startFrameCallbacks();
  }

  private async recoverDevice(message: string, generation: number): Promise<void> {
    if (this.destroyed) {
      this.onError?.(new RendererRuntimeError(`WebGPU device lost: ${message}`));
      return;
    }
    if (generation <= this.lastRecoveredGeneration) return;
    await this.waitForIdle();
    if (this.destroyed) return;
    if (!this.recoveryBudget.tryConsume(performance.now())) {
      this.stopFrameCallbacks();
      this.onError?.(new RendererGpuFaultError(`WebGPU device was lost repeatedly: ${message}`));
      return;
    }
    this.rebuilding = true;
    try {
      if (!await this.pauseFrameWork()) return;
      if (generation <= this.lastRecoveredGeneration) return;
      this.frameCompletion = null;
      this.destroyPresentation();
      this.device?.destroy();
      await this.createDevice();
      this.configureContext();
      this.createSourceTexture();
      await this.initializePresentation();
      await this.commitPipelineGeneration();
      this.lastRecoveredGeneration = generation;
      this.rebuilding = false;
      await this.renderCurrentFrame();
      this.startFrameCallbacks();
    } catch (error) {
      this.onError?.(new RendererRuntimeError('WebGPU device recovery failed.', { cause: error as Error }));
    } finally {
      this.rebuilding = false;
    }
  }

  public destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.stopFrameCallbacks();
    if (this.cleanupScheduled) return;
    this.cleanupScheduled = true;
    void this.waitForIdle().then(async () => {
      await this.frameCompletion?.catch(() => undefined);
      this.releaseResources();
    });
  }

  private releaseResources(): void {
    const releases: Array<() => void> = [
      ...this.pipelines.map(pipeline => () => pipelineDestroy(pipeline)),
      () => this.destroyPipelineTextures(this.pipelineTextures),
      ...(this.buildingPipelineTextures
        ? [() => this.destroyPipelineTextures(this.buildingPipelineTextures as Set<GPUTexture>)]
        : []),
      () => this.videoFrameTexture?.destroy(),
      () => this.destroyPresentation(),
      () => this.context?.unconfigure(),
      () => this.device?.destroy(),
    ];
    for (const release of releases) {
      try {
        release();
      } catch (error) {
        log.warn('[Anime4K] Renderer cleanup failed:', error);
      }
    }
    this.pipelines = [];
  }
}
