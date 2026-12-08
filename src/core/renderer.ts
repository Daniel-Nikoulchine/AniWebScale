import type { Dimensions, EnhancementEffect, RenderStats, RealEsrganPhaseStats } from '../types';
import {
  scheduleEffectsForTarget,
  scheduledEffectPipelineKey,
} from '../shared/effect-scheduling';
import {
  createAnime4KShaderDevice,
  discardPendingAnime4KConvs,
  encodeAnime4KPass,
  prepareAnime4KConvs,
} from '../shared/wgsl-rewrite';
import { RendererInitializationError, RendererRuntimeError } from './errors';
import { loadPipelineConstructor } from './pipeline-loader';
import type { Anime4KPipeline } from './pipeline-types';
import {
  pipelineAfterSubmit,
  pipelineDestroy,
  pipelineOutputDimensions,
  pipelinePhaseStats,
  pipelineSkippedFrames,
} from './pipeline-types';
import { OverloadTracker } from './render-stats';
import type { FrameGenerationHistory } from './frame-generation';
import { EventScope } from '../shared/event-scope';
import { waitForVideoMetadata } from '../shared/wait-for-video-metadata';
import { log } from '../utils/logger';

import {
  PRESENT_CURRENT_FRAME,
  PRESENT_INTERMEDIATE_FRAME,
  PRESENT_PREVIOUS_FRAME,
  adaptivePresentationWGSL,
  fullscreenQuadWGSL,
} from './renderer-presentation';
import {
  isHighBitVideoFrameFormat,
  logAdapterInfo as logAdapterInfoImpl,
} from './renderer-device';
export { PRESENT_CURRENT_FRAME, PRESENT_INTERMEDIATE_FRAME, PRESENT_PREVIOUS_FRAME };

export interface RendererGpuProvider {
  requestAdapter(options?: GPURequestAdapterOptions): Promise<GPUAdapter | null>;
  getPreferredCanvasFormat?(): GPUTextureFormat;
  requestDevice?(adapter: GPUAdapter): Promise<GPUDevice>;
  createVideoFrame?(video: HTMLVideoElement): VideoFrame;
}

export interface RendererOptions {
  video: HTMLVideoElement;
  canvas: HTMLCanvasElement;
  effects: EnhancementEffect[];
  targetDimensions: Dimensions;
  frameGenerationEnabled: boolean;
  gpu?: RendererGpuProvider;
  onError?: (error: Error) => void;
  onFirstFrameRendered?: (source: HTMLVideoElement) => void;
  onStats?: (stats: RenderStats) => void;
}

export class Renderer {
  private video: HTMLVideoElement;
  private readonly canvas: HTMLCanvasElement;
  private effects: EnhancementEffect[];
  private targetDimensions: Dimensions;
  private frameGenerationEnabled: boolean;
  private readonly onError?: (error: Error) => void;
  private readonly onFirstFrameRendered?: (source: HTMLVideoElement) => void;
  private readonly onStats?: RendererOptions['onStats'];

  private device!: GPUDevice;
  private anime4kDevice!: GPUDevice;
  private readonly gpu: RendererGpuProvider;
  private context!: GPUCanvasContext;
  private format!: GPUTextureFormat;
  private videoFrameTexture!: GPUTexture;
  private pipelines: Anime4KPipeline[] = [];
  private finalTexture!: GPUTexture;
  private presentationPipeline: GPURenderPipeline | null = null;
  private presentationBindGroupLayout: GPUBindGroupLayout | null = null;
  private presentationBindGroup: GPUBindGroup | null = null;
  private presentationSampler: GPUSampler | null = null;
  private presentationUniform: GPUBuffer | null = null;
  private presentationFinalTexture: GPUTexture | null = null;
  private presentationHistoryTextures: [GPUTexture, GPUTexture] | null = null;
  private presentationHistoryBindGroups: [GPUBindGroup, GPUBindGroup] | null = null;
  private presentationHistoryIndex = 0;
  private frameGenerationHistory: FrameGenerationHistory | null = null;
  private frameGenerationHistoryReady = false;
  private generatedFrameAnimationId: number | null = null;
  private frameGenerationStartedAt = 0;
  private playbackFlushPending = false;
  private pipelineTextures = new Set<GPUTexture>();
  private buildingPipelineTextures: Set<GPUTexture> | null = null;
  private pipelineEffectKey = '';

  private destroyed = false;
  private frameCallbackId: number | null = null;
  private frameCompletion: Promise<void> | null = null;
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
  private stateUpdateChain: Promise<void> = Promise.resolve();
  private cleanupScheduled = false;
  private readonly playbackStoppedHandler = () => this.handlePlaybackStopped();
  private readonly videoEvents = new EventScope();

  private renderedSinceSample = 0;
  private statsWindowStarted = performance.now();
  private smoothedRenderMs = 0;
  private droppedFrames = 0;
  private realesrganSkippedHighWater = 0;
  private lastStatsEmit = 0;
  private lastCallbackMediaTime: number | null = null;
  private frameBudgetMs = 1000 / 24;
  private readonly overloadTracker = new OverloadTracker();

  private constructor(options: RendererOptions) {
    this.video = options.video;
    this.canvas = options.canvas;
    this.effects = options.effects;
    this.targetDimensions = options.targetDimensions;
    this.frameGenerationEnabled = options.frameGenerationEnabled;
    this.gpu = options.gpu ?? navigator.gpu;
    this.onError = options.onError;
    this.onFirstFrameRendered = options.onFirstFrameRendered;
    this.onStats = options.onStats;
    this.videoFrameHandler = this.createVideoFrameHandler(this.video, this.videoSourceRevision);
    this.observePlaybackEvents();
  }

  public static async create(options: RendererOptions): Promise<Renderer> {
    const renderer = new Renderer(options);
    try {
      await renderer.initialize();
      return renderer;
    } catch (error) {
      renderer.destroy();
      if (error instanceof RendererInitializationError) throw error;
      throw new RendererInitializationError(
        error instanceof Error ? error.message : 'WebGPU renderer initialization failed.',
        { cause: error as Error },
      );
    }
  }

  private observePlaybackEvents(): void {
    this.videoEvents?.on(this.video, 'pause', this.playbackStoppedHandler);
    this.videoEvents?.on(this.video, 'ended', this.playbackStoppedHandler);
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
      adapter = await this.gpu.requestAdapter();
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
      this.device = this.gpu.requestDevice
        ? await this.gpu.requestDevice(adapter)
        : await adapter.requestDevice();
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
    } catch { void 0; }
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

  private async detectSourceTextureFormat(): Promise<GPUTextureFormat> {
    if (this.video.readyState < this.video.HAVE_CURRENT_DATA) return this.sourceTextureFormat;
    try {
      const frame = this.gpu.createVideoFrame
        ? this.gpu.createVideoFrame(this.video)
        : new VideoFrame(this.video);
      try {
        return isHighBitVideoFrameFormat(frame.format) ? 'rgba16float' : 'rgba8unorm';
      } finally {
        frame.close();
      }
    } catch {
      return 'rgba8unorm';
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
      for (let index = 0; index < scheduled.effects.length; index += 1) {
        const effect = scheduled.effects[index];
        await new Promise<void>(resolve => setTimeout(resolve, 0));
        if (this.destroyed) throw new Error('Renderer was destroyed while compiling enhancement shaders.');
        const Constructor = await loadPipelineConstructor(effect.className);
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
      } catch { void 0; }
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
      } catch { void 0; }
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

  private async copyCurrentVideoFrame(): Promise<void> {
    const size: GPUExtent3D = [this.video.videoWidth, this.video.videoHeight, 1];
    if (this.useImageBitmap) {
      this.bitmapFrames += 1;
      if (this.bitmapFrames % 60 === 0) {
        try {
          this.device.queue.copyExternalImageToTexture({ source: this.video }, { texture: this.videoFrameTexture }, size);
          this.useImageBitmap = false;
          return;
        } catch (error) {
          if (this.isSecurityError(error)) throw error;
        }
      }
      const bitmap = await createImageBitmap(this.video);
      try {
        this.device.queue.copyExternalImageToTexture({ source: bitmap }, { texture: this.videoFrameTexture }, size);
      } finally {
        bitmap.close();
      }
      return;
    }

    try {
      this.device.queue.copyExternalImageToTexture({ source: this.video }, { texture: this.videoFrameTexture }, size);
    } catch (error) {
      if (this.isSecurityError(error)) throw error;
      const bitmap = await createImageBitmap(this.video);
      try {
        this.device.queue.copyExternalImageToTexture({ source: bitmap }, { texture: this.videoFrameTexture }, size);
        this.useImageBitmap = true;
      } finally {
        bitmap.close();
      }
    }
  }

  private handlePlaybackStopped(): void {
    this.onGeneratedPlaybackStopped();
  }

  private async processFrame(): Promise<boolean> {
    if (this.destroyed || this.rebuilding || this.video.readyState < this.video.HAVE_CURRENT_DATA) return false;
    if (this.video.videoWidth !== this.videoFrameTexture.width
        || this.video.videoHeight !== this.videoFrameTexture.height
        || this.sourceFormatStale) {
      await this.rebuildForSourceResize();
      return false;
    }

    const started = performance.now();
    await this.copyCurrentVideoFrame();
    if (this.destroyed) return false;
    let encoder: GPUCommandEncoder;
    try {
      encoder = this.device.createCommandEncoder({ label: 'Anime4K frame' });
      this.pipelines.forEach(pipeline => encodeAnime4KPass(pipeline, encoder));
    } catch (error) {
      if (this.isSecurityError(error)) throw error;
      this.droppedFrames += 1;
      this.runAfterSubmit();
      return false;
    }
    let generateIntermediate: boolean;
    try {
      generateIntermediate = this.prepareGeneratedFrame(encoder);
    } catch (error) {
      if (this.isSecurityError(error)) throw error;
      this.droppedFrames += 1;
      this.runAfterSubmit();
      return false;
    }
    try {
      this.encodePresentation(encoder);
    } catch {
      this.droppedFrames += 1;
      this.runAfterSubmit();
      return false;
    }
    try {
      this.device.queue.submit([encoder.finish()]);
    } catch (error) {
      if (this.isSecurityError(error)) throw error;
      this.droppedFrames += 1;
      this.runAfterSubmit();
      return false;
    }
    this.runAfterSubmit();
    this.frameCompletion = this.device.queue.onSubmittedWorkDone().then(() => {
      try {
        if (this.destroyed) return;
        if (generateIntermediate) this.scheduleGeneratedIntermediateFrame();
        this.recordStats(performance.now() - started);
        if (!this.firstFrameRendered) {
          this.firstFrameRendered = true;
          this.onFirstFrameRendered?.(this.video);
          this.probeSourceTextureFormat();
        }
      } catch (error) {
        log.warn('[Anime4K] Frame completion callback failed:', error);
      }
    }, () => undefined);
    return true;
  }

  private recordStats(renderMs: number): void {
    const now = performance.now();
    this.smoothedRenderMs = this.smoothedRenderMs === 0
      ? renderMs
      : this.smoothedRenderMs * 0.8 + renderMs * 0.2;
    this.renderedSinceSample += 1;

    if (now - this.lastStatsEmit >= 500) {
      const elapsed = Math.max(1, now - this.statsWindowStarted);
      const presentationFps = this.renderedSinceSample * 1000 / elapsed;
      const realesrgan = this.collectRealesrganPhaseStats();
      const skippedTotal = this.collectRealesrganSkipped();
      let warning: boolean;

      if (realesrgan && realesrgan.count > 0) {
        realesrgan.enhancedFps = realesrgan.count * 1000 / elapsed;
        warning = this.overloadTracker.recordSample(
          realesrgan.inferMs > this.frameBudgetMs || realesrgan.enhancedFps < presentationFps * 0.7,
          now,
        );
        this.onStats?.({
          fps: presentationFps,
          renderMs: this.smoothedRenderMs,
          droppedFrames: this.droppedFrames + skippedTotal,
          warning,
          realesrgan,
          frameBudgetMs: this.frameBudgetMs,
        });
      } else {
        warning = this.overloadTracker.recordSample(
          this.smoothedRenderMs > this.frameBudgetMs,
          now,
        );
        this.onStats?.({
          fps: presentationFps,
          renderMs: this.smoothedRenderMs,
          droppedFrames: this.droppedFrames,
          warning,
          frameBudgetMs: this.frameBudgetMs,
        });
      }
      this.lastStatsEmit = now;
      this.statsWindowStarted = now;
      this.renderedSinceSample = 0;
    }
  }

  private runAfterSubmit(): void {
    this.pipelines.forEach(pipeline => pipelineAfterSubmit(pipeline));
  }

  private collectRealesrganPhaseStats(): RealEsrganPhaseStats | null {
    let firstReported: RealEsrganPhaseStats | null = null;
    for (const pipeline of this.pipelines) {
      const stats = pipelinePhaseStats(pipeline);
      if (!stats) continue;
      if (pipeline.getOutputTexture() === this.finalTexture) return stats;
      firstReported ??= stats;
    }
    return firstReported;
  }

  private collectRealesrganSkipped(): number {
    let total = 0;
    for (const pipeline of this.pipelines) {
      total += pipelineSkippedFrames(pipeline);
    }
    if (total > this.realesrganSkippedHighWater) this.realesrganSkippedHighWater = total;
    return this.realesrganSkippedHighWater;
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
    if (this.video.paused || this.video.ended) {
      this.markGeneratedPausedForSeek();
    }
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
      this.flushGeneratedFrame();
    }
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
    } catch { void 0; }
  }

  private enqueueStateUpdate(operation: () => Promise<void>): Promise<void> {
    const result = this.stateUpdateChain.then(operation, operation);
    this.stateUpdateChain = result.catch(() => undefined);
    return result;
  }

  private async initializePresentation(): Promise<void> {
    this.presentationBindGroupLayout = this.device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: {} },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: {} },
        { binding: 3, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      ],
    });
    this.presentationPipeline = await this.device.createRenderPipelineAsync({
      layout: this.device.createPipelineLayout({ bindGroupLayouts: [this.presentationBindGroupLayout] }),
      vertex: {
        module: this.device.createShaderModule({ code: fullscreenQuadWGSL }),
        entryPoint: 'vertexMain',
      },
      fragment: {
        module: this.device.createShaderModule({ code: adaptivePresentationWGSL }),
        entryPoint: 'fragmentMain',
        targets: [{ format: this.format }],
      },
      primitive: { topology: 'triangle-list' },
    });
    this.presentationSampler = this.device.createSampler({
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
      minFilter: 'linear',
      magFilter: 'linear',
    });
    this.presentationUniform = this.device.createBuffer({
      label: 'Frame interpolation factor',
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.bindCurrentPresentation();
  }

  private attachPresentationTexture(finalTexture: GPUTexture): void {
    this.presentationFinalTexture = finalTexture;
    this.releasePresentationHistory();
    this.bindCurrentPresentation();
  }

  private ensurePresentationHistory(enabled: boolean): FrameGenerationHistory | null {
    if (!enabled || !this.presentationFinalTexture) return null;
    this.releasePresentationHistory();
    const descriptor: GPUTextureDescriptor = {
      label: 'Frame generation history',
      size: [this.presentationFinalTexture.width, this.presentationFinalTexture.height, 1],
      format: this.presentationFinalTexture.format,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    };
    const first = this.device.createTexture(descriptor);
    const second = this.device.createTexture(descriptor);
    this.presentationHistoryTextures = [first, second];
    this.presentationHistoryBindGroups = [
      this.createPresentationHistoryBindGroup(first, second),
      this.createPresentationHistoryBindGroup(second, first),
    ];
    this.presentationHistoryIndex = 0;
    this.bindCurrentPresentation();
    const thisRef = this;
    return {
      seed: encoder => {
        thisRef.copyPresentationTextureTo(encoder, first);
        thisRef.copyPresentationTextureTo(encoder, second);
      },
      capture: encoder => {
        const textures = thisRef.presentationHistoryTextures;
        if (!textures) return;
        thisRef.copyPresentationTextureTo(encoder, thisRef.presentationHistoryIndex === 0 ? textures[1] : textures[0]);
      },
      swap: () => {
        thisRef.presentationHistoryIndex = thisRef.presentationHistoryIndex === 0 ? 1 : 0;
        thisRef.bindCurrentPresentation();
      },
    };
  }

  private releasePresentationHistory(): void {
    for (const texture of this.presentationHistoryTextures ?? []) {
      try {
        texture.destroy();
      } catch { void 0; }
    }
    this.presentationHistoryTextures = null;
    this.presentationHistoryBindGroups = null;
    this.presentationHistoryIndex = 0;
  }

  private createPresentationHistoryBindGroup(previous: GPUTexture, current: GPUTexture): GPUBindGroup {
    return this.device.createBindGroup({
      layout: this.presentationBindGroupLayout as GPUBindGroupLayout,
      entries: [
        { binding: 0, resource: this.presentationSampler as GPUSampler },
        { binding: 1, resource: previous.createView() },
        { binding: 2, resource: current.createView() },
        { binding: 3, resource: { buffer: this.presentationUniform as GPUBuffer } },
      ],
    });
  }

  private copyPresentationTextureTo(encoder: GPUCommandEncoder, target: GPUTexture): void {
    const source = this.presentationFinalTexture as GPUTexture;
    encoder.copyTextureToTexture(
      { texture: source },
      { texture: target },
      [source.width, source.height, 1],
    );
  }

  private bindCurrentPresentation(): void {
    const history = this.presentationHistoryBindGroups?.[this.presentationHistoryIndex] ?? null;
    if (history) {
      this.presentationBindGroup = history;
      return;
    }
    if (!this.presentationFinalTexture || !this.presentationBindGroupLayout || !this.presentationSampler || !this.presentationUniform) {
      this.presentationBindGroup = null;
      return;
    }
    this.presentationBindGroup = this.device.createBindGroup({
      layout: this.presentationBindGroupLayout,
      entries: [
        { binding: 0, resource: this.presentationSampler },
        { binding: 1, resource: this.presentationFinalTexture.createView() },
        { binding: 2, resource: this.presentationFinalTexture.createView() },
        { binding: 3, resource: { buffer: this.presentationUniform } },
      ],
    });
  }

  private writePresentationFactor(factor: Float32Array<ArrayBuffer>): void {
    if (!this.presentationUniform) return;
    this.device.queue.writeBuffer(this.presentationUniform, 0, factor);
  }

  private encodePresentation(encoder: GPUCommandEncoder): void {
    if (!this.presentationPipeline || !this.presentationBindGroup) return;
    const renderPass = encoder.beginRenderPass({
      colorAttachments: [{
        view: this.context.getCurrentTexture().createView(),
        clearValue: { r: 0, g: 0, b: 0, a: 1 },
        loadOp: 'clear',
        storeOp: 'store',
      }],
    });
    renderPass.setPipeline(this.presentationPipeline);
    renderPass.setBindGroup(0, this.presentationBindGroup);
    renderPass.draw(6);
    renderPass.end();
  }

  private presentFrame(factor: Float32Array<ArrayBuffer>, label: string): void {
    this.writePresentationFactor(factor);
    const encoder = this.device.createCommandEncoder({ label });
    this.encodePresentation(encoder);
    this.device.queue.submit([encoder.finish()]);
  }

  private destroyPresentation(): void {
    this.releasePresentationHistory();
    try {
      this.presentationUniform?.destroy();
    } catch { void 0; }
    this.presentationUniform = null;
    this.presentationBindGroup = null;
  }

  private async commitPipelineGeneration(onGenerationBuilt?: () => void): Promise<void> {
    await this.buildPipelines();
    onGenerationBuilt?.();
    this.attachPresentationTexture(this.finalTexture);
    this.createFrameGenerationResources();
  }

  private createFrameGenerationResources(): void {
    this.destroyFrameGenerationResources();
    this.frameGenerationHistory = this.ensurePresentationHistory(this.frameGenerationEnabled);
  }

  private destroyFrameGenerationResources(): void {
    this.stopGeneratedFrameAnimation();
    this.frameGenerationHistory = null;
    this.frameGenerationHistoryReady = false;
    this.releasePresentationHistory();
  }

  private prepareGeneratedFrame(encoder: GPUCommandEncoder): boolean {
    if (!this.frameGenerationEnabled || !this.frameGenerationHistory) {
      this.writePresentationFactor(PRESENT_CURRENT_FRAME);
      return false;
    }
    this.stopGeneratedFrameAnimation();
    if (!this.frameGenerationHistoryReady) {
      this.frameGenerationHistory.seed(encoder);
      this.frameGenerationHistoryReady = true;
      this.writePresentationFactor(PRESENT_CURRENT_FRAME);
      return false;
    }

    this.frameGenerationHistory.swap();
    this.frameGenerationHistory.capture(encoder);
    this.writePresentationFactor(PRESENT_PREVIOUS_FRAME);
    return true;
  }

  private renderHistoryFrame(factor: Float32Array<ArrayBuffer>, label: string): void {
    if (this.destroyed || !this.frameGenerationEnabled
        || !this.frameGenerationHistoryReady || this.rebuilding) return;
    try {
      this.presentFrame(factor, label);
    } catch (error) {
      log.warn('[Anime4K] Frame generation present failed:', error);
    }
  }

  private renderGeneratedIntermediate(): void {
    this.renderHistoryFrame(PRESENT_INTERMEDIATE_FRAME, 'Generated intermediate frame');
  }

  private onGeneratedPlaybackStopped(): void {
    this.stopGeneratedFrameAnimation();
    this.playbackFlushPending = true;
    this.flushGeneratedFrame();
  }

  private markGeneratedPausedForSeek(): void {
    this.stopGeneratedFrameAnimation();
    this.playbackFlushPending = true;
  }

  private flushGeneratedFrame(): void {
    if (!this.playbackFlushPending) return;
    if (!this.video.paused && !this.video.ended) {
      this.playbackFlushPending = false;
      return;
    }
    if (this.destroyed || !this.frameGenerationEnabled || !this.frameGenerationHistoryReady) {
      this.playbackFlushPending = false;
      return;
    }
    if (this.frameProcessing || this.rebuilding) return;
    this.playbackFlushPending = false;
    this.renderHistoryFrame(PRESENT_CURRENT_FRAME, 'Frame generation pause flush');
  }

  private scheduleGeneratedIntermediateFrame(): void {
    if (!this.frameGenerationEnabled || this.destroyed
        || this.video.paused || this.video.ended) return;
    this.frameGenerationStartedAt = performance.now();
    const tick = (now: number) => {
      this.generatedFrameAnimationId = null;
      if (this.destroyed || !this.frameGenerationEnabled || this.rebuilding) return;
      if (this.frameProcessing) {
        this.generatedFrameAnimationId = requestAnimationFrame(tick);
        return;
      }
      if (this.video.paused || this.video.ended) {
        this.onGeneratedPlaybackStopped();
        return;
      }
      if (now - this.frameGenerationStartedAt >= this.frameBudgetMs * 0.5) {
        this.renderGeneratedIntermediate();
        return;
      }
      this.generatedFrameAnimationId = requestAnimationFrame(tick);
    };
    this.generatedFrameAnimationId = requestAnimationFrame(tick);
  }

  private stopGeneratedFrameAnimation(): void {
    if (this.generatedFrameAnimationId !== null) {
      cancelAnimationFrame(this.generatedFrameAnimationId);
      this.generatedFrameAnimationId = null;
    }
  }

  private destroyGeneratedFrame(): void {
    this.stopGeneratedFrameAnimation();
    this.playbackFlushPending = false;
  }

  private refreshFrameGenerationResources(): void {
    this.createFrameGenerationResources();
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
      this.flushGeneratedFrame();
    }
  }

  public updateConfiguration(options: {
    effects: EnhancementEffect[];
    targetDimensions: Dimensions;
    frameGenerationEnabled: boolean;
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
    frameGenerationEnabled: boolean;
  }): { isUnchanged: boolean; needsPipelineRebuild: boolean; frameGenerationChanged: boolean } {
    const nextPipelineEffectKey = scheduledEffectPipelineKey(
      options.effects,
      { width: this.video.videoWidth, height: this.video.videoHeight },
      options.targetDimensions,
    );
    const needsPipelineRebuild = nextPipelineEffectKey !== this.pipelineEffectKey;
    const dimensionsChanged = this.targetDimensions.width !== options.targetDimensions.width
      || this.targetDimensions.height !== options.targetDimensions.height;
    const frameGenerationChanged = this.frameGenerationEnabled !== options.frameGenerationEnabled;
    return {
      isUnchanged: !needsPipelineRebuild && !dimensionsChanged && !frameGenerationChanged,
      needsPipelineRebuild,
      frameGenerationChanged,
    };
  }

  private async applyConfiguration(options: {
    effects: EnhancementEffect[];
    targetDimensions: Dimensions;
    frameGenerationEnabled: boolean;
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
    const previousFrameGenerationEnabled = this.frameGenerationEnabled;
    let gpuStateChanged = false;
    let configurationCommitted = false;
    let postConfigurationError: RendererRuntimeError | null = null;
    try {
      this.effects = options.effects;
      this.targetDimensions = options.targetDimensions;
      this.frameGenerationEnabled = options.frameGenerationEnabled;
      if (diff.needsPipelineRebuild) {
        await this.waitForQueueIdle();
        await this.commitPipelineGeneration(() => { gpuStateChanged = true; });
      } else if (diff.frameGenerationChanged) {
        await this.waitForQueueIdle();
        gpuStateChanged = true;
        this.refreshFrameGenerationResources();
      }
      this.canvas.width = options.targetDimensions.width;
      this.canvas.height = options.targetDimensions.height;
      configurationCommitted = true;
    } catch (error) {
      this.effects = previousEffects;
      this.targetDimensions = previousTargetDimensions;
      this.frameGenerationEnabled = previousFrameGenerationEnabled;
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
          this.frameProcessing = true;
          try {
            await this.processFrame();
          } catch (error) {
            this.destroy();
            postConfigurationError = new RendererRuntimeError('Rendering the updated configuration failed.', {
              cause: error as Error,
            });
          } finally {
            this.frameProcessing = false;
          }
          const followUpMetadata = this.takePendingFrame();
          if (followUpMetadata && !this.destroyed) await this.drainFrames(followUpMetadata);
        }
      } else if (pendingMetadata && !this.destroyed) {
        await this.drainFrames(pendingMetadata);
      }
      this.flushGeneratedFrame();
      this.startFrameCallbacks();
    }
    if (postConfigurationError) throw postConfigurationError;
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
      this.videoEvents?.dispose();
      this.video = newVideo;
      this.videoFrameHandler = this.createVideoFrameHandler(this.video, this.videoSourceRevision);
      this.observePlaybackEvents();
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
      this.flushGeneratedFrame();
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
      this.startFrameCallbacks();
    } catch (error) {
      this.onError?.(new RendererRuntimeError('WebGPU device recovery failed.', { cause: error as Error }));
    } finally {
      this.rebuilding = false;
      this.flushGeneratedFrame();
    }
  }

  public destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.videoEvents?.dispose();
    this.stopFrameCallbacks();
    this.destroyGeneratedFrame();
    if (this.cleanupScheduled) return;
    this.cleanupScheduled = true;
    void this.waitForIdle().then(async () => {
      await this.frameCompletion?.catch(() => undefined);
      this.releaseResources();
    });
  }

  private releaseResources(): void {
    const releases: Array<() => void> = [
      () => this.destroyFrameGenerationResources(),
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
