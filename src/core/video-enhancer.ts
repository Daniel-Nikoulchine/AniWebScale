import { errorMessage } from '../shared/error-message';
import {
  ANIME4K_APPLIED_ATTR,
  ANIME4K_FULLSCREEN_AUTO_ATTR,
  ANIME4K_PROTECTED_PLAYBACK_ATTR,
} from '../constants';
import type {
  Anime4KWebExtSettings,
  RenderStats,
} from '../types';
import {
  calculateAutoTargetDimensions,
  isProcessingEnabled,
} from '../shared/presets';
import {
  allowsNativeFallback,
  assertBackendCompatibility,
  classifyFallbackReason,
  hasProtectedPlaybackSignal,
  isWindowsPlatform,
  selectInitialBackend,
} from '../shared/backend-selection';
import type { SelectedBackend } from '../shared/backend-selection';
import { fullscreenContext } from './fullscreen-context';
import type { NativeFallbackReason } from '../shared/native-fallback-request';
import { createNativeSessionClient, type NativeSessionClient } from './native-session-client';
import { getEffectsForPreset, getSettings } from '../utils/settings';
import { pipelineSettingsChanged } from '../utils/settings-change';
import { OverlayManager, showEnhancementNotification } from './overlay-manager';
import { FullscreenLayoutManager } from './fullscreen-layout-manager';
import { EnhancerTransition } from './enhancer-transition';
import { EnhancerStatsConsumer } from './enhancer-stats-consumer';
import { EnhancerNativeObserver } from './enhancer-native-observer';
import { EnhancerFirstFrameWatchdog } from './enhancer-first-frame-watchdog';
import { EventScope } from '../shared/event-scope';
import { isGpuFault } from './errors';
import type { Renderer } from './renderer';
import type { RealEsrganCapHeight } from '../shared/realesrgan-auto-cap';
import { waitForVideoMetadata } from '../shared/wait-for-video-metadata';
import type { VideoDiagnostics } from '../shared/video-diagnostics';
import { log } from '../utils/logger';

import {
  FULLSCREEN_RECONCILE_DELAY_MS,
  FULLSCREEN_RECONCILE_IMMEDIATE_MS,
  shouldMarkAutoFullscreen,
  type NativeSessionEnded,
} from './video-enhancer-shared';

export { shouldMarkAutoFullscreen };

function createVideoId(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export class VideoEnhancer {
  private lastError: string | null = null;
  private static activeEnhancer: VideoEnhancer | null = null;

  private video: HTMLVideoElement;
  private readonly transitions = new EnhancerTransition();
  private currentSettings: Anime4KWebExtSettings | null = null;
  private readonly overlay: OverlayManager;
  private readonly fullscreenLayout: FullscreenLayoutManager;
  private readonly videoId: string;
  private encryptedDetected = false;
  private destroyed = false;
  private lastEncryptedHandlingAt = 0;
  private readonly targetResizeObserver: ResizeObserver;
  private readonly events = new EventScope();
  private videoEvents = new EventScope();
  private reconcileDebounceTimer?: number | undefined;
  private automaticSession = false;
  private gpuFaulted = false;
  private readonly firstFrameWatchdog: EnhancerFirstFrameWatchdog;
  private readonly nativeObserver: EnhancerNativeObserver;
  private readonly statsConsumer: EnhancerStatsConsumer;

  private readonly targetChangeHandler = () => {
    this.statsConsumer.scheduleAutoTargetUpdate();
    this.scheduleReconcile();
  };
  private readonly reconcileNow = () => {
    this.scheduleReconcile(FULLSCREEN_RECONCILE_IMMEDIATE_MS);
  };
  private readonly unsubscribeFullscreenContext: () => void;

  private readonly bfcacheRestoreHandler = (event: Event) => {
    if (!(event as PageTransitionEvent).persisted || !this.transitions.isNativeActive) return;
    void this.stopEnhancement().then(this.reconcileNow, () => undefined);
  };

  private handleNativeSessionEnded(ended: NativeSessionEnded): void {
    if (ended.message) this.lastError = ended.message;
    void this.transitions.supersede(() => {
      this.releaseBackend();
      this.presentIdle();
      void this.native.release(this.videoId);
      if (ended.message !== null) showEnhancementNotification(ended.message);
      return Promise.resolve();
    });
  }

  private readonly encryptedHandler = () => {
    this.encryptedDetected = true;
    void this.handleEncryptedPlayback();
  };

  private readonly pageProtectedPlaybackHandler = () => {
    if (this.encryptedDetected) return;
    this.encryptedDetected = true;
    void this.handleEncryptedPlayback();
  };

  private constructor(video: HTMLVideoElement, private readonly native: NativeSessionClient) {
    this.video = video;
    this.videoId = createVideoId();
    this.video.dataset.anime4kVideoId = this.videoId;
    this.video.addEventListener('encrypted', this.encryptedHandler);
    this.events.on(window, 'anime4k-protected-playback', this.pageProtectedPlaybackHandler);
    if (document.documentElement?.hasAttribute(ANIME4K_PROTECTED_PLAYBACK_ATTR)) {
      this.encryptedDetected = true;
    }
    this.overlay = OverlayManager.create(this.video);
    this.statsConsumer = new EnhancerStatsConsumer({
      transitions: this.transitions,
      settings: () => this.currentSettings,
      video: () => this.video,
      isDestroyed: () => this.destroyed,
      setOverlayStats: stats => this.overlay.setStats(stats),
      sizeCanvas: (width, height) => this.overlay.sizeCanvas(width, height),
      onRendererError: error => this.handleRendererError(error),
    });
    this.nativeObserver = new EnhancerNativeObserver({
      videoId: this.videoId,
      native: this.native,
      transitions: this.transitions,
      video: () => this.video,
      handleStats: stats => this.handleStats(stats),
      handleSessionEnded: ended => this.handleNativeSessionEnded(ended),
      scheduleReconcile: delay => this.scheduleReconcile(delay),
    });
    this.firstFrameWatchdog = new EnhancerFirstFrameWatchdog({
      isDestroyed: () => this.destroyed,
      hasRenderer: () => this.transitions.isWebGPUActive,
      video: () => this.video,
      isCanvasVisible: () => this.overlay.isCanvasVisible,
      stopEnhancement: () => this.stopEnhancement(),
      startEnhancement: () => this.startEnhancement(),
    });
    this.fullscreenLayout = new FullscreenLayoutManager(this.video);
    this.targetResizeObserver = new ResizeObserver(this.targetChangeHandler);
    this.targetResizeObserver.observe(this.video);
    this.events.on(window, 'resize', this.targetChangeHandler);
    this.unsubscribeFullscreenContext = fullscreenContext.subscribe(this.reconcileNow);
    this.observeVideoEvents(this.video);
    this.events.on(window, 'anime4k-native-session', this.nativeObserver.handleSessionEvent);
    this.events.on(window, 'pageshow', this.bfcacheRestoreHandler);
    void getSettings().then(settings => {
      if (this.destroyed) return;
      this.currentSettings = settings;
      this.applyAutoFullscreenMarker(settings);
      this.scheduleReconcile(FULLSCREEN_RECONCILE_IMMEDIATE_MS);
    }).catch(error => {
      log.info('[Anime4K] Could not initialize fullscreen automation:', errorMessage(error));
    });
  }

  public static create(video: HTMLVideoElement, nativeClient?: NativeSessionClient): VideoEnhancer {
    return new VideoEnhancer(video, nativeClient ?? createNativeSessionClient());
  }

  private async claimVideo(revision: number): Promise<boolean> {
    const claim = await this.native.claim(this.videoId);
    if (!this.transitions.isCurrent(revision)) return false;
    if (!claim.ok) throw new Error(claim.message || 'Another Anime4K instance could not be stopped.');
    if (VideoEnhancer.activeEnhancer && VideoEnhancer.activeEnhancer !== this) {
      await VideoEnhancer.activeEnhancer.stopEnhancement({ releaseClaim: false });
    }
    return this.transitions.isCurrent(revision);
  }

  private commitActiveSlot(): void {
    VideoEnhancer.activeEnhancer = this;
    this.video.setAttribute(ANIME4K_APPLIED_ATTR, 'true');
    this.lastError = null;
    this.gpuFaulted = false;
  }

  private observeVideoEvents(video: HTMLVideoElement): void {
    this.videoEvents.on(video, 'loadedmetadata', this.reconcileNow);
    this.videoEvents.on(video, 'playing', this.reconcileNow);
    this.videoEvents.on(video, 'resize', this.reconcileNow);
  }

  private isProtectedPlayback(): boolean {
    return hasProtectedPlaybackSignal({
      encryptedDetected: this.encryptedDetected,
      hasMediaKeys: Boolean(this.video.mediaKeys),
      pageProtectedPlaybackDetected: Boolean(
        document.documentElement?.hasAttribute(ANIME4K_PROTECTED_PLAYBACK_ATTR),
      ),
      hostname: location.hostname,
    });
  }

  private isNativeAvailable(): boolean {
    const platform = navigator.platform ?? '';
    return platform === '' || isWindowsPlatform(platform);
  }

  private selectBackend(settings: Anime4KWebExtSettings): SelectedBackend {
    return selectInitialBackend({
      requested: settings.backend,
      protectedPlayback: this.isProtectedPlayback(),
      webgpuAvailable: Boolean(navigator.gpu),
      nativeAvailable: this.isNativeAvailable(),
    });
  }

  private async startEnhancement(settings?: Anime4KWebExtSettings): Promise<void> {
    if (this.destroyed || this.transitions.isActive || this.transitions.isPending) return;
    await this.transitions.supersede(async revision => {
      try {
        await this.startSelectedBackend(settings ?? this.currentSettings ?? await getSettings(), revision);
      } catch (error) {
        if (!this.transitions.isCurrent(revision)) return;
        this.lastError = errorMessage(error);
        log.info('[Anime4K] Enhancement could not be started:', this.lastError);
        await this.stopAndNotify(error instanceof Error ? error.message : 'Anime4K could not be started.');
      }
    });
  }

  private async startSelectedBackend(settings: Anime4KWebExtSettings, revision: number): Promise<void> {
    if (!this.transitions.isCurrent(revision)) return;
    if (!isProcessingEnabled(settings.mode)) {
      this.currentSettings = settings;
      this.applyAutoFullscreenMarker(null);
      return;
    }
    const selectedBackend = this.selectBackend(settings);
    assertBackendCompatibility(selectedBackend, this.isNativeAvailable());
    this.currentSettings = settings;
    const preload = selectedBackend === 'native' ? null : this.preloadRenderer();
    if (!await this.claimVideo(revision)) return;
    const started = selectedBackend === 'native'
      ? await this.startNative(this.nativeStartReason(settings), settings, revision)
      : await this.startRenderer(settings, revision, preload!);
    if (!started) return;
    this.commitActiveSlot();
    this.firstFrameWatchdog.arm();
  }

  private nativeStartReason(settings: Anime4KWebExtSettings): NativeFallbackReason {
    if (settings.backend === 'native') return 'native-selected';
    return this.isProtectedPlayback() ? 'eme' : 'webgpu-unavailable';
  }

  private preloadRenderer(): { metadata: Promise<void>; renderer: Promise<typeof import('./renderer')> } {
    const metadata = waitForVideoMetadata(this.video);
    const renderer = import(/* webpackChunkName: "renderer" */ './renderer');
    void Promise.allSettled([metadata, renderer]);
    return { metadata, renderer };
  }

  private async startRenderer(
    settings: Anime4KWebExtSettings,
    revision: number,
    preload: { metadata: Promise<void>; renderer: Promise<typeof import('./renderer')> },
  ): Promise<boolean> {
    if (!navigator.gpu) throw new Error('WebGPU is not available in this browser context.');
    await preload.metadata;
    if (!this.transitions.isCurrent(revision)) return false;

    const video = this.video;
    const targetDimensions = calculateAutoTargetDimensions(video);
    this.overlay.sizeCanvas(targetDimensions.width, targetDimensions.height);
    const effects = getEffectsForPreset(settings.mode, settings.quality, settings.realesrganCapHeight);

    let renderer: Renderer | null = null;
    try {
      renderer = await this.createRenderer(revision, effects, targetDimensions, video, preload.renderer);
      if (!renderer) return false;
      await this.followReplacedVideo(renderer, effects, video, targetDimensions, revision);
    } catch (error) {
      renderer?.destroy();
      if (!this.transitions.isCurrent(revision)) return false;
      this.gpuFaulted = isGpuFault(error);
      if (!allowsNativeFallback(settings.backend, this.isNativeAvailable())) throw error;
      return this.startNative(classifyFallbackReason(error), settings, revision);
    }
    if (!this.transitions.isCurrent(revision)) {
      renderer.destroy();
      return false;
    }
    this.transitions.activate({ kind: 'webgpu', renderer });
    if (renderer.hasRenderedCurrentSource()) this.overlay.showCanvas();
    return true;
  }

  private async createRenderer(
    revision: number,
    effects: ReturnType<typeof getEffectsForPreset>,
    targetDimensions: ReturnType<typeof calculateAutoTargetDimensions>,
    video: HTMLVideoElement,
    rendererModule?: Promise<typeof import('./renderer')>,
  ): Promise<Renderer | null> {
    const { Renderer: WebGPURenderer } = await (rendererModule
      ?? import(/* webpackChunkName: "renderer" */ './renderer'));
    if (!this.transitions.isCurrent(revision)) return null;
    let created: Renderer | null = null;
    const isActiveRenderer = () => created !== null && this.transitions.renderer === created;
    created = await WebGPURenderer.create({
      video,
      canvas: this.overlay.getCanvas(),
      effects,
      targetDimensions,
      onFirstFrameRendered: source => {
        if (isActiveRenderer() && source === this.video) this.overlay.showCanvas();
      },
      onStats: stats => {
        if (isActiveRenderer()) this.handleStats(stats);
      },
      shouldSampleStats: () => {
        const settings = this.currentSettings;
        return settings !== null
          && (settings.statsEnabled || settings.mode === 'REALESRGAN');
      },
      onError: error => {
        if (isActiveRenderer()) void this.handleRendererError(error);
      },
    });
    return created;
  }

  private async followReplacedVideo(
    renderer: Renderer,
    effects: ReturnType<typeof getEffectsForPreset>,
    initialVideo: HTMLVideoElement,
    initialTargetDimensions: ReturnType<typeof calculateAutoTargetDimensions>,
    revision: number,
  ): Promise<void> {
    let rendererVideo = initialVideo;
    let targetDimensions = initialTargetDimensions;
    while (rendererVideo !== this.video && this.transitions.isCurrent(revision)) {
      const nextVideo = this.video;
      await renderer.updateVideoSource(nextVideo);
      rendererVideo = nextVideo;
      const nextTarget = calculateAutoTargetDimensions(nextVideo);
      if (nextTarget.width === targetDimensions.width && nextTarget.height === targetDimensions.height) continue;
      await renderer.updateConfiguration({ effects, targetDimensions: nextTarget });
      targetDimensions = nextTarget;
      this.overlay.sizeCanvas(nextTarget.width, nextTarget.height);
    }
  }

  private async startNative(
    reason: NativeFallbackReason,
    settings: Anime4KWebExtSettings,
    revision: number,
  ): Promise<boolean> {
    const rect = this.video.getBoundingClientRect();
    const response = await this.native.requestFallback({
      videoId: this.videoId,
      reason,
      configuration: {
        mode: settings.mode,
        quality: settings.quality,
      },
      rect: {
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
        devicePixelRatio: window.devicePixelRatio || 1,
      },
    });
    if (!this.transitions.isCurrent(revision)) return false;
    if (!response.ok || typeof response.sessionId !== 'string') {
      throw new Error(response.message || 'The native Anime4K renderer is unavailable.');
    }
    this.transitions.activate({ kind: 'native', sessionId: response.sessionId });
    this.nativeObserver.start();
    return true;
  }

  private async switchToNative(
    reason: NativeFallbackReason,
    settings: Anime4KWebExtSettings,
    revision: number,
    messages: { blocked: string; failed: string },
  ): Promise<void> {
    if (!allowsNativeFallback(settings.backend, this.isNativeAvailable())) {
      await this.stopAndNotify(messages.blocked);
      throw new Error(messages.blocked);
    }
    this.releaseBackend();
    this.overlay.hideCanvas();
    try {
      if (!await this.claimVideo(revision)) return;
      if (await this.startNative(reason, settings, revision)) this.commitActiveSlot();
    } catch (error) {
      if (!this.transitions.isCurrent(revision)) return;
      await this.stopAndNotify(error instanceof Error ? error.message : messages.failed);
      throw error;
    }
  }

  private async handOverToNative(
    reason: NativeFallbackReason,
    messages: { blocked: string; failed: string },
  ): Promise<void> {
    await this.transitions.supersede(async revision => {
      const settings = this.currentSettings ?? await getSettings();
      if (!this.transitions.isCurrent(revision)) return;
      await this.switchToNative(reason, settings, revision, messages);
    }).catch((error: unknown) => {
      log.info('[Anime4K] The native handover failed:', errorMessage(error));
    });
  }

  private async stopAndNotify(message: string): Promise<void> {
    await this.stopEnhancement();
    if (!this.destroyed) showEnhancementNotification(message);
  }

  private async handleEncryptedPlayback(): Promise<void> {
    if (this.destroyed || this.transitions.isNativeActive || this.native.hasActiveFallback(this.videoId)) return;
    if (!this.transitions.isWebGPUActive && !this.transitions.isPending) return;
    const now = Date.now();
    if (now - this.lastEncryptedHandlingAt < 500) return;
    this.lastEncryptedHandlingAt = now;
    await this.handOverToNative('eme', {
      blocked: 'Protected playback cannot use the forced WebGPU backend. Select Auto or Native instead.',
      failed: 'Protected playback cannot be captured.',
    });
  }

  private async handleRendererError(error: Error): Promise<void> {
    this.lastError = error.message;
    if (this.destroyed) return;
    this.gpuFaulted = isGpuFault(error);
    log.info('[Anime4K] WebGPU stopped; attempting the configured fallback:', error.message);
    await this.handOverToNative(classifyFallbackReason(error), {
      blocked: error.message || 'The video frame cannot be processed with WebGPU.',
      failed: 'Video frames cannot be processed on this site.',
    });
  }

  private get lastStats(): RenderStats | null {
    return this.statsConsumer.lastStats;
  }

  private handleStats(stats: RenderStats): void {
    this.statsConsumer.handleStats(stats);
  }

  private get effectiveAutoCap(): RealEsrganCapHeight | null {
    return this.statsConsumer.effectiveAutoCap;
  }

  public updateSettings(newSettings: Anime4KWebExtSettings): Promise<void> {
    return this.transitions.enqueue(() => this.applySettings(newSettings)).catch((error: unknown) => {
      this.lastError = errorMessage(error);
      throw error;
    });
  }

  private async applySettings(newSettings: Anime4KWebExtSettings): Promise<void> {
    if (this.destroyed) return;
    const processingEnabled = isProcessingEnabled(newSettings.mode);
    const selectedBackend = this.selectBackend(newSettings);
    if (processingEnabled) assertBackendCompatibility(selectedBackend, this.isNativeAvailable());
    const previousSettings = this.currentSettings;
    this.currentSettings = newSettings;
    this.statsConsumer.applyStatsSettings(newSettings, previousSettings);
    this.applyAutoFullscreenMarker(newSettings);

    if (previousSettings && !pipelineSettingsChanged(previousSettings, newSettings)
        && previousSettings.extensionEnabled === newSettings.extensionEnabled) return;
    this.gpuFaulted = false;

    if (!processingEnabled) {
      await this.applyDisabledSettings();
      return;
    }
    if (!this.transitions.isActive) {
      await this.startWhenIdle();
      return;
    }
    if (this.transitions.isNativeActive) {
      if (selectedBackend === 'native') await this.updateNativeConfiguration(newSettings, previousSettings);
      else await this.switchNativeToWebGPU(newSettings);
      return;
    }
    if (selectedBackend === 'native') {
      await this.transitions.supersede(revision => this.switchToNative('native-selected', newSettings, revision, {
        blocked: 'The native fallback is disabled while Backend is forced to WebGPU.',
        failed: 'The native renderer could not be started.',
      }));
      return;
    }
    await this.reconfigureRenderer(newSettings, previousSettings);
  }

  private get hasLiveWork(): boolean {
    return this.transitions.isActive || this.transitions.isPending || this.native.hasPendingFallback(this.videoId);
  }

  private async applyDisabledSettings(): Promise<void> {
    if (this.hasLiveWork) await this.stopEnhancement();
    else this.presentIdle();
  }

  private async startWhenIdle(): Promise<void> {
    if (this.hasLiveWork) await this.stopEnhancement();
    this.reconcileNow();
  }

  private async updateNativeConfiguration(
    newSettings: Anime4KWebExtSettings,
    previousSettings: Anime4KWebExtSettings | null,
  ): Promise<void> {
    await this.transitions.supersede(async revision => {
      try {
        const response = await this.native.updateConfiguration({
          ...this.nativeSessionReference(),
          configuration: {
            mode: newSettings.mode,
            quality: newSettings.quality,
          },
        });
        if (!response.ok) {
          throw new Error(response.message || 'The native renderer could not apply the selected configuration.');
        }
      } catch (error) {
        if (!this.transitions.isCurrent(revision)) return;
        this.restoreSettings(previousSettings);
        throw error;
      }
    });
  }

  private async switchNativeToWebGPU(newSettings: Anime4KWebExtSettings): Promise<void> {
    await this.transitions.supersede(async revision => {
      const session = this.nativeSessionReference();
      this.releaseBackend();
      this.overlay.setStats(null);
      try {
        await this.native.stop(session);
        if (!this.transitions.isCurrent(revision)) return;
        if (!await this.claimVideo(revision)) return;
        if (await this.startRenderer(newSettings, revision, this.preloadRenderer())) this.commitActiveSlot();
      } catch (error) {
        if (!this.transitions.isCurrent(revision)) return;
        await this.stopAndNotify(error instanceof Error ? error.message : 'The backend could not be changed.');
        throw error;
      }
    });
  }

  private nativeSessionReference(): { sessionId?: string; videoId: string } {
    const sessionId = this.transitions.nativeSessionId;
    return { ...(sessionId !== null ? { sessionId } : {}), videoId: this.videoId };
  }

  private async reconfigureRenderer(
    newSettings: Anime4KWebExtSettings,
    previousSettings: Anime4KWebExtSettings | null,
  ): Promise<void> {
    const renderer = this.transitions.renderer;
    if (!renderer) return;
    try {
      await renderer.updateConfiguration({
        effects: getEffectsForPreset(newSettings.mode, newSettings.quality, newSettings.realesrganCapHeight),
        targetDimensions: calculateAutoTargetDimensions(this.video),
      });
    } catch (error) {
      if (this.transitions.renderer !== renderer) return;
      this.restoreSettings(previousSettings);
      if (renderer.isDestroyed()) await this.stopEnhancement();
      throw error;
    }
  }

  private restoreSettings(previousSettings: Anime4KWebExtSettings | null): void {
    this.currentSettings = previousSettings;
    this.applyAutoFullscreenMarker(previousSettings);
  }

  public getDiagnostics(): VideoDiagnostics {
    const settings = this.currentSettings;
    const stats = this.lastStats;
    const canvasSize = this.overlay.canvasSize();
    const presentation = this.transitions.isPending ? 'starting'
      : this.transitions.isNativeActive ? 'native-windows'
        : this.transitions.isWebGPUActive ? 'webgpu' : 'idle';
    let inference: VideoDiagnostics['inference'] = 'none';
    if (this.transitions.isActive && settings && settings.mode !== 'OFF') {
      if (settings.mode !== 'REALESRGAN') inference = 'anime4k';
      else if (this.transitions.isNativeActive) inference = 'native-windows';
      else if (!stats?.realesrgan) inference = 'pending';
      else if (stats.realesrgan.nativePct > 0) inference = 'native-vulkan';
      else if (stats.realesrgan.runnerPct > 0) inference = 'webgpu';
      else inference = 'pending';
    }
    return {
      presentation, inference,
      mode: settings?.mode ?? null,
      quality: settings?.quality ?? null,
      source: { width: this.video.videoWidth, height: this.video.videoHeight },
      output: this.transitions.isWebGPUActive && canvasSize.width > 0 && canvasSize.height > 0
        ? { width: canvasSize.width, height: canvasSize.height } : null,
      effectiveCap: settings?.mode === 'REALESRGAN' && this.transitions.isWebGPUActive
        ? this.effectiveAutoCap ?? settings.realesrganCapHeight : null,
      fps: stats?.fps ?? null,
      lastError: this.lastError ?? null,
    };
  }

  public getVideoElement(): HTMLVideoElement {
    return this.video;
  }

  public getVideoId(): string {
    return this.videoId;
  }

  public get isDestroyed(): boolean {
    return this.destroyed;
  }

  public detach(): void {
    this.overlay.detach();
    this.targetResizeObserver.disconnect();
    this.video.removeEventListener('encrypted', this.encryptedHandler);
    this.statsConsumer.clearAutoTargetUpdate();
    this.clearReconcileDebounce();
    this.video.removeAttribute(ANIME4K_APPLIED_ATTR);
    this.video.removeAttribute(ANIME4K_FULLSCREEN_AUTO_ATTR);
  }

  public async reattach(newVideo: HTMLVideoElement): Promise<void> {
    if (this.destroyed) return;
    this.statsConsumer.clearAutoTargetUpdate();
    this.clearReconcileDebounce();
    this.video.removeEventListener('encrypted', this.encryptedHandler);
    this.videoEvents.dispose();
    this.videoEvents = new EventScope();
    this.video = newVideo;
    this.observeVideoEvents(this.video);
    this.fullscreenLayout.updateVideo(newVideo);
    this.video.dataset.anime4kVideoId = this.videoId;
    this.video.addEventListener('encrypted', this.encryptedHandler);
    this.applyAutoFullscreenMarker(this.currentSettings);
    this.targetResizeObserver.disconnect();
    this.targetResizeObserver.observe(this.video);
    this.overlay.reattach(newVideo);
    window.dispatchEvent(new CustomEvent('anime4k-video-reattached', {
      detail: { videoId: this.videoId, video: newVideo },
    }));
    const renderer = this.transitions.renderer;
    if (renderer) {
      try {
        await renderer.updateVideoSource(newVideo);
      } catch (error) {
        if (this.destroyed || this.transitions.renderer !== renderer) return;
        await this.handleRendererError(
          error instanceof Error ? error : new Error('The replacement video frame could not be processed.'),
        );
      }
    }
    if (this.destroyed) return;
    if (this.transitions.isActive) this.video.setAttribute(ANIME4K_APPLIED_ATTR, 'true');
    this.scheduleReconcile(FULLSCREEN_RECONCILE_IMMEDIATE_MS);
  }

  public destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    void this.stopEnhancement().catch(error => {
      log.warn('[Anime4K] Failed to finish enhancement cleanup:', error);
    });
    this.transitions.close();
    this.video.removeEventListener('encrypted', this.encryptedHandler);
    this.targetResizeObserver.disconnect();
    this.events.dispose();
    this.videoEvents.dispose();
    this.unsubscribeFullscreenContext();
    this.statsConsumer.clearAutoTargetUpdate();
    this.clearReconcileDebounce();
    this.overlay.destroy();
    this.fullscreenLayout.exit();
    if (this.video.dataset.anime4kVideoId === this.videoId) delete this.video.dataset.anime4kVideoId;
    this.video.removeAttribute(ANIME4K_FULLSCREEN_AUTO_ATTR);
  }

  public async stopEnhancement(options: { releaseClaim?: boolean } = {}): Promise<void> {
    await this.transitions.supersede(async () => {
      this.firstFrameWatchdog.disarm();
      this.transitions.invalidateReconcile();
      this.clearReconcileDebounce();
      const mustStopNative = this.transitions.isNativeActive || this.native.hasPendingFallback(this.videoId);
      const session = this.nativeSessionReference();
      this.releaseBackend();
      this.presentIdle();
      if (options.releaseClaim !== false) void this.native.release(this.videoId);
      if (!mustStopNative) return;
      try {
        await this.native.stop(session);
      } catch (error) {
        log.warn('[Anime4K] Failed to stop native renderer:', error);
      }
    });
  }

  private releaseBackend(): void {
    const released = this.transitions.release();
    this.statsConsumer.release();
    this.nativeObserver.reset();
    if (released?.kind === 'webgpu') released.renderer.destroy();
  }

  private presentIdle(): void {
    this.transitions.settleIdle();
    this.automaticSession = false;
    this.overlay.setStats(null);
    this.overlay.hideCanvas();
    this.fullscreenLayout.exit();
    this.video.removeAttribute(ANIME4K_APPLIED_ATTR);
    if (VideoEnhancer.activeEnhancer === this) VideoEnhancer.activeEnhancer = null;
  }

  private applyAutoFullscreenMarker(settings: Anime4KWebExtSettings | null): void {
    const mark = shouldMarkAutoFullscreen(settings) && !this.destroyed;
    if (mark) {
      if (this.video.getAttribute(ANIME4K_FULLSCREEN_AUTO_ATTR) !== 'true') {
        this.video.setAttribute(ANIME4K_FULLSCREEN_AUTO_ATTR, 'true');
      }
    } else if (this.video.hasAttribute(ANIME4K_FULLSCREEN_AUTO_ATTR)) {
      this.video.removeAttribute(ANIME4K_FULLSCREEN_AUTO_ATTR);
    }
  }

  private scheduleReconcile(delay = FULLSCREEN_RECONCILE_DELAY_MS): void {
    if (this.destroyed) return;
    fullscreenContext.invalidatePreferred();
    const revision = this.transitions.beginReconcile();
    if (this.reconcileDebounceTimer) window.clearTimeout(this.reconcileDebounceTimer);
    this.reconcileDebounceTimer = window.setTimeout(() => {
      this.reconcileDebounceTimer = undefined;
      if (this.hasAbandonedStart()) {
        void this.stopEnhancement();
        return;
      }
      void this.transitions.enqueue(() => this.reconcileFullscreen(revision));
    }, delay);
  }

  private hasAbandonedStart(): boolean {
    return this.automaticSession
      && this.transitions.isPending
      && this.video.isConnected
      && !fullscreenContext.hasContext(this.video)
      && !fullscreenContext.hasPlayerSignal(this.video);
  }

  private clearReconcileDebounce(): void {
    if (this.reconcileDebounceTimer) {
      window.clearTimeout(this.reconcileDebounceTimer);
      this.reconcileDebounceTimer = undefined;
    }
  }

  private async reconcileFullscreen(revision: number): Promise<void> {
    if (this.destroyed || !this.transitions.isReconcileCurrent(revision)) return;
    if (!this.video.isConnected) return;
    let settings: Anime4KWebExtSettings;
    try {
      settings = this.currentSettings ?? await getSettings();
    } catch (error) {
      log.info('[Anime4K] Could not load settings for fullscreen reconcile:', errorMessage(error));
      return;
    }
    if (this.destroyed || !this.transitions.isReconcileCurrent(revision)) return;
    this.currentSettings = settings;
    const processingEnabled = isProcessingEnabled(settings.mode);
    this.applyAutoFullscreenMarker(settings);
    const explicitContext = fullscreenContext.hasContext(this.video);
    const playerFullscreenSignal = fullscreenContext.hasPlayerSignal(this.video);
    if (!explicitContext && !playerFullscreenSignal) {
      this.nativeObserver.retryBlocked = false;
      this.gpuFaulted = false;
    }
    const shouldRun = processingEnabled
      && (explicitContext || playerFullscreenSignal)
      && !this.nativeObserver.retryBlocked
      && (!this.gpuFaulted || this.hasLiveWork)
      && fullscreenContext.preferredVideo() === this.video;

    if (shouldRun) {
      if (this.transitions.isActive) this.fullscreenLayout.enter();
      else if (!this.transitions.isPending && !this.native.hasActiveFallback(this.videoId)) {
        this.fullscreenLayout.enter();
        this.automaticSession = true;
        await this.startEnhancement(settings);
        if (!this.transitions.isActive) {
          this.automaticSession = false;
          this.fullscreenLayout.exit();
        }
      }
      return;
    }

    if (this.automaticSession || this.hasLiveWork) await this.stopEnhancement();
  }
}
