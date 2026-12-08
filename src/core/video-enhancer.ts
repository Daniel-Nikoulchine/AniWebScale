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
  MODE_TO_ID,
} from '../shared/presets';
import {
  allowsNativeFallback,
  hasProtectedPlaybackSignal,
  selectInitialBackend,
} from '../shared/backend-selection';
import type { SelectedBackend } from '../shared/backend-selection';
import { assertBackendCompatibility, classifyFallbackReason } from './video-backend-policy';
import { fullscreenContext } from './fullscreen-context';
import type { NativeFallbackReason } from '../shared/native-fallback-request';
import {
  createNativeSessionClient,
  type NativeFallbackOutcome,
  type NativeSessionClient,
} from './native-session-client';
import { getEffectsForPreset, getSettings } from '../utils/settings';
import { pipelineSettingsChanged } from '../utils/settings-change';
import { OverlayManager } from './overlay-manager';
import { FullscreenLayoutManager } from './fullscreen-layout-manager';
import { EnhancerTransition } from './enhancer-transition';
import { EventScope } from '../shared/event-scope';
import type { Renderer } from './renderer';
import { showEnhancementNotification } from './video-enhancer-view';
import { blocksNativeRetry } from '../shared/native-retry';
import { matchesExpectedNativeEvent } from '../shared/session-recovery';
import { RealEsrganAutoCap, type RealEsrganCapHeight } from '../shared/realesrgan-auto-cap';
import { formatRealEsrganError, REALESRGAN_ERROR_CODES } from '../shared/realesrgan-error-codes';
import { OverloadTracker } from './render-stats';
import type { VideoDiagnostics } from '../shared/video-diagnostics';

export const FULLSCREEN_RECONCILE_DELAY_MS = 90;
export const FULLSCREEN_RECONCILE_IMMEDIATE_MS = 0;
export const FULLSCREEN_RECONCILE_RETRY_MS = 250;

const AUTO_TARGET_REFRESH_DELAY_MS = 150;

export interface NativeSessionEnded {
  message: string | null;
  retryCaptureAfterFailedExit: boolean;
}

export function shouldMarkAutoFullscreen(settings: Anime4KWebExtSettings | null): boolean {
  return settings !== null
    && settings.autoFullscreenEnabled
    && isProcessingEnabled(settings.mode, settings.frameGenerationEnabled);
}

export class VideoEnhancer {
  private lastError: string | null = null;
  private static activeEnhancer: VideoEnhancer | null = null;

  private renderer: Renderer | null = null;
  private video!: HTMLVideoElement;
  private readonly transitions = new EnhancerTransition();
  private currentModeId: string | null = null;
  private currentSettings: Anime4KWebExtSettings | null = null;
  private readonly overlay: OverlayManager;
  private readonly fullscreenLayout: FullscreenLayoutManager;
  private readonly videoId: string;
  private encryptedDetected = false;
  private destroyed = false;
  private lastEncryptedHandlingAt = 0;
  private readonly targetResizeObserver: ResizeObserver;
  private firstFrameWatchdogTimer?: number;
  private firstFrameWatchdogFired = false;
  private readonly events = new EventScope();
  private videoEvents = new EventScope();
  private reconcileDebounceTimer?: number;
  private automaticSession = false;
  private nativeRetryBlocked = false;
  private nativeSessionId: string | null = null;
  private nativePlaybackTimer?: number;
  private readonly nativeOverloadTracker = new OverloadTracker();
  private lastDroppedFrames = 0;
  private autoCap: RealEsrganAutoCap | null = null;
  private targetUpdateTimer?: number;
  private lastStats: RenderStats | null = null;

  private readonly targetChangeHandler = () => {
    this.scheduleAutoTargetUpdate();
    this.scheduleReconcile();
  };
  private readonly videoFrameHandler = () => {
    this.scheduleReconcile(FULLSCREEN_RECONCILE_IMMEDIATE_MS);
  };
  private readonly fullscreenChangeHandler = () => {
    this.scheduleReconcile(FULLSCREEN_RECONCILE_IMMEDIATE_MS);
  };
  private readonly mediaActivityHandler = () => {
    this.scheduleReconcile(FULLSCREEN_RECONCILE_IMMEDIATE_MS);
  };
  private readonly windowScrollHandler = () => {
    this.scheduleReconcile(FULLSCREEN_RECONCILE_IMMEDIATE_MS);
  };
  private readonly unsubscribeFullscreenContext: () => void;

  private readonly bfcacheRestoreHandler = (event: Event) => {
    if (!(event as PageTransitionEvent).persisted || !this.transitions.isNativeActive) return;
    void this.stopEnhancement().then(
      () => this.scheduleReconcile(FULLSCREEN_RECONCILE_IMMEDIATE_MS),
      () => undefined,
    );
  };

  private readonly nativeSessionHandler = (event: Event) => {
    this.handleNativeSessionEvent(event);
  };

  private handleNativeSessionEnded(ended: NativeSessionEnded): void {
    if (ended.message) this.lastError = ended.message;
    void this.transition(async revision => {
      if (!this.isTransitionCurrent(revision)) return;
      this.resetEnhancementState();
      this.video.removeAttribute(ANIME4K_APPLIED_ATTR);
      this.fullscreenLayout.exit();
      this.releaseActiveEnhancer();
      void this.native.release(this.videoId);
      if (ended.message !== null) showEnhancementNotification(ended.message);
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
    this.videoId = crypto.randomUUID?.() ?? `anime4k-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    this.video.dataset.anime4kVideoId = this.videoId;
    this.video.addEventListener('encrypted', this.encryptedHandler);
    this.events.on(window, 'anime4k-protected-playback', this.pageProtectedPlaybackHandler);
    if (document.documentElement?.hasAttribute(ANIME4K_PROTECTED_PLAYBACK_ATTR)) {
      this.encryptedDetected = true;
    }
    this.overlay = OverlayManager.create(this.video);
    this.fullscreenLayout = new FullscreenLayoutManager(this.video);
    this.targetResizeObserver = new ResizeObserver(this.targetChangeHandler);
    this.targetResizeObserver.observe(this.video);
    this.events.on(window, 'resize', this.targetChangeHandler);
    this.events.on(window, 'scroll', this.windowScrollHandler, true);
    this.unsubscribeFullscreenContext = fullscreenContext.subscribe(this.fullscreenChangeHandler);
    this.observeVideoEvents(this.video);
    this.events.on(window, 'anime4k-native-session', this.nativeSessionHandler);
    this.events.on(window, 'pageshow', this.bfcacheRestoreHandler);
    void getSettings().then(settings => {
      if (this.destroyed) return;
      this.currentSettings = settings;
      this.applyAutoFullscreenMarker(settings);
      this.scheduleReconcile(FULLSCREEN_RECONCILE_IMMEDIATE_MS);
    }).catch(error => {
      console.info('[Anime4K] Could not initialize fullscreen automation:', error instanceof Error ? error.message : String(error));
    });
  }

  public static create(video: HTMLVideoElement, nativeClient?: NativeSessionClient): VideoEnhancer {
    return new VideoEnhancer(video, nativeClient ?? createNativeSessionClient());
  }

  private beginTransition(): number {
    return this.transitions.begin();
  }

  private transition(work: (revision: number) => Promise<void>): Promise<void> {
    return this.transitions.transition(work);
  }

  private async claimActiveSlot(revision: number): Promise<boolean> {
    if (VideoEnhancer.activeEnhancer && VideoEnhancer.activeEnhancer !== this) {
      await VideoEnhancer.activeEnhancer.stopEnhancement({ releaseClaim: false });
      if (!this.isTransitionCurrent(revision)) return false;
    }
    return true;
  }

  private commitActiveSlot(): void {
    VideoEnhancer.activeEnhancer = this;
    this.video.setAttribute(ANIME4K_APPLIED_ATTR, 'true');
    this.lastError = null;
  }

  private observeVideoEvents(video: HTMLVideoElement): void {
    this.videoEvents.on(video, 'loadedmetadata', this.mediaActivityHandler);
    this.videoEvents.on(video, 'playing', this.mediaActivityHandler);
    this.videoEvents.on(video, 'resize', this.mediaActivityHandler);
    this.videoEvents.on(video, 'timeupdate', this.videoFrameHandler);
  }

  private isTransitionCurrent(revision: number): boolean {
    return this.transitions.isCurrent(revision);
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

  private selectBackend(settings: Anime4KWebExtSettings): SelectedBackend {
    return selectInitialBackend({
      requested: settings.backend,
      protectedPlayback: this.isProtectedPlayback(),
      webgpuAvailable: Boolean(navigator.gpu),
    });
  }

  private async startEnhancement(settings?: Anime4KWebExtSettings): Promise<void> {
    if (this.renderer || this.transitions.isNativeActive || this.destroyed || this.transitions.isStarting) return;
    const revision = this.beginTransition();
    try {
      settings ??= this.currentSettings ?? await getSettings();
      if (!this.isTransitionCurrent(revision)) return;
      if (!isProcessingEnabled(settings.mode, settings.frameGenerationEnabled)) {
        this.currentSettings = settings;
        this.currentModeId = null;
        this.applyAutoFullscreenMarker(null);
        this.transitions.markIdle();
        return;
      }
      const selectedBackend = this.selectBackend(settings);
      assertBackendCompatibility(selectedBackend);
      this.currentSettings = settings;
      const claim = await this.native.claim(this.videoId);
      if (!this.isTransitionCurrent(revision)) return;
      if (!claim.ok) throw new Error(claim.message || 'Another Anime4K instance could not be stopped.');
      if (!await this.claimActiveSlot(revision)) return;

      if (selectedBackend === 'native') {
        const reason: NativeFallbackReason = settings.backend === 'native'
          ? 'native-selected'
          : this.isProtectedPlayback() ? 'eme' : 'webgpu-unavailable';
        try {
          if (!await this.requestNativeFallback(reason, settings, revision)) return;
        } catch (error) {
          if (!this.isTransitionCurrent(revision)) return;
          throw error;
        }
      } else if (selectedBackend === 'webgpu') {
        if (!await this.initRenderer(settings, revision)) return;
      }
      if (!this.isTransitionCurrent(revision)) return;
      this.commitActiveSlot();
      this.armFirstFrameWatchdog();
    } catch (error) {
      if (!this.isTransitionCurrent(revision)) return;
      this.lastError = error instanceof Error ? error.message : String(error);
      console.info('[Anime4K] Enhancement could not be started:', this.lastError);
      await this.stopEnhancement({ stopNative: false });
      if (!this.destroyed) {
        showEnhancementNotification(error instanceof Error ? error.message : 'Anime4K could not be started.');
      }
    } finally {
      if (this.transitions.isStarting && this.isTransitionCurrent(revision)) this.transitions.markIdle();
    }
  }

  private async initRenderer(settings: Anime4KWebExtSettings, revision: number): Promise<boolean> {
    if (!navigator.gpu) throw new Error('WebGPU is not available in this browser context.');
    if (this.video.readyState < this.video.HAVE_METADATA) {
      const video = this.video;
      await new Promise<void>((resolve, reject) => {
        const loaded = () => { cleanup(); resolve(); };
        const failed = () => { cleanup(); reject(new Error('The video metadata could not be loaded.')); };
        const stalled = window.setTimeout(failed, 10_000);
        const cleanup = () => {
          window.clearTimeout(stalled);
          video.removeEventListener('loadedmetadata', loaded);
          video.removeEventListener('error', failed);
        };
        video.addEventListener('loadedmetadata', loaded, { once: true });
        video.addEventListener('error', failed, { once: true });
      });
    }
    if (!this.isTransitionCurrent(revision)) return false;

    let rendererVideo = this.video;
    let rendererTargetDimensions = calculateAutoTargetDimensions(rendererVideo);
    const canvas = this.overlay.getCanvas();
    canvas.width = rendererTargetDimensions.width;
    canvas.height = rendererTargetDimensions.height;
    const effects = getEffectsForPreset(settings.mode, settings.quality, settings.realesrganCapHeight);
    this.currentModeId = MODE_TO_ID[settings.mode];

    let createdRenderer: Renderer | null = null;
    try {
      const { Renderer: WebGPURenderer } = await import('./renderer');
      if (!this.isTransitionCurrent(revision)) return false;
      const ownsRenderer = (source?: HTMLVideoElement) => !this.destroyed && (
        this.isTransitionCurrent(revision)
          && (!source || source === this.video)
          && createdRenderer !== null
          && this.renderer === createdRenderer
      );
      const renderer = await WebGPURenderer.create({
        video: rendererVideo,
        canvas,
        effects,
        targetDimensions: rendererTargetDimensions,
        frameGenerationEnabled: settings.frameGenerationEnabled,
        onFirstFrameRendered: source => {
          if (ownsRenderer(source)) this.overlay.showCanvas();
        },
        onProgress: () => undefined,
        onStats: stats => {
          if (ownsRenderer()) this.handleStats(stats);
        },
        onError: error => {
          if (ownsRenderer()) void this.handleRendererError(error);
        },
      });
      createdRenderer = renderer;
      if (!this.isTransitionCurrent(revision)) {
        renderer.destroy();
        return false;
      }
      while (rendererVideo !== this.video && this.isTransitionCurrent(revision)) {
        const nextVideo = this.video;
        await renderer.updateVideoSource(nextVideo);
        rendererVideo = nextVideo;
        const nextTarget = calculateAutoTargetDimensions(nextVideo);
        if (nextTarget.width !== rendererTargetDimensions.width
            || nextTarget.height !== rendererTargetDimensions.height) {
          await renderer.updateConfiguration({
            effects,
            targetDimensions: nextTarget,
            frameGenerationEnabled: settings.frameGenerationEnabled,
          });
          rendererTargetDimensions = nextTarget;
          canvas.width = nextTarget.width;
          canvas.height = nextTarget.height;
        }
      }
      if (!this.isTransitionCurrent(revision)) {
        renderer.destroy();
        return false;
      }
      this.renderer = renderer;
      this.transitions.markWebGPUActive();
      if (renderer.hasRenderedCurrentSource()) this.overlay.showCanvas();
      return true;
    } catch (error) {
      if (createdRenderer && this.renderer !== createdRenderer) createdRenderer.destroy();
      if (!this.isTransitionCurrent(revision)) return false;
      if (!allowsNativeFallback(settings.backend)) throw error;
      const reason = classifyFallbackReason(error);
      return this.requestNativeFallback(reason, settings, revision);
    }
  }

  private async requestNativeFallback(
    reason: NativeFallbackReason,
    settings: Anime4KWebExtSettings,
    revision: number,
  ): Promise<boolean> {
    if (!this.isTransitionCurrent(revision)) return false;
    if (!allowsNativeFallback(settings.backend)) {
      throw new Error('The native fallback is disabled while Backend is forced to WebGPU.');
    }
    this.releaseWebGPUResources();
    this.overlay.hideCanvas();
    const rect = this.video.getBoundingClientRect();
    let response: NativeFallbackOutcome;
    try {
      response = await this.native.requestFallback({
        videoId: this.videoId,
        reason,
        configuration: {
          mode: settings.mode,
          quality: settings.quality,
          frameGenerationEnabled: settings.frameGenerationEnabled,
        },
        rect: {
          x: rect.x,
          y: rect.y,
          width: rect.width,
          height: rect.height,
          devicePixelRatio: window.devicePixelRatio || 1,
        },
      });
    } catch (error) {
      if (!this.isTransitionCurrent(revision)) return false;
      throw error;
    }
    if (!this.isTransitionCurrent(revision)) return false;
    if (!response.ok || typeof response.sessionId !== 'string') {
      throw new Error(response.message || 'The native Anime4K renderer is unavailable.');
    }
    this.transitions.markNativeActive();
    this.beginNativeSession(response.sessionId);
    this.currentModeId = MODE_TO_ID[settings.mode];
    return true;
  }

  private async switchToNative(
    reason: NativeFallbackReason,
    settings: Anime4KWebExtSettings,
    options: {
      blockedMessage?: string;
      fallbackErrorMessage: string;
      throwOnFailure?: boolean;
    },
    existingRevision?: number,
  ): Promise<boolean> {
    const revision = existingRevision ?? this.beginTransition();
    if (!allowsNativeFallback(settings.backend)) {
      await this.stopEnhancement({ stopNative: false });
      const blockedMessage = options.blockedMessage
        ?? 'The native fallback is disabled while Backend is forced to WebGPU.';
      if (!this.destroyed) showEnhancementNotification(blockedMessage);
      if (options.throwOnFailure) throw new Error(blockedMessage);
      return false;
    }
    this.releaseWebGPUResources();
    this.overlay.hideCanvas();
    try {
      if (!await this.requestNativeFallback(reason, settings, revision)) return false;
    } catch (error) {
      if (!this.isTransitionCurrent(revision)) return false;
      await this.stopEnhancement({ stopNative: false });
      if (!this.destroyed) {
        showEnhancementNotification(error instanceof Error ? error.message : options.fallbackErrorMessage);
      }
      if (options.throwOnFailure) throw error;
      return false;
    }
    if (!this.isTransitionCurrent(revision)) return false;
    if (!await this.claimActiveSlot(revision)) return false;
    this.commitActiveSlot();
    return true;
  }

  private async handleEncryptedPlayback(): Promise<void> {
    if (this.destroyed) return;
    if (!this.renderer && !this.transitions.isNativeActive && !this.transitions.isStarting) return;
    if (this.transitions.isNativeActive) return;
    const now = Date.now();
    if (now - this.lastEncryptedHandlingAt < 500) return;
    this.lastEncryptedHandlingAt = now;
    await this.transition(async revision => {
      const settings = this.currentSettings ?? await getSettings();
      if (!this.isTransitionCurrent(revision)) return;
      await this.switchToNative('eme', settings, {
        blockedMessage: 'Protected playback cannot use the forced WebGPU backend. Select Auto or Native instead.',
        fallbackErrorMessage: 'Protected playback cannot be captured.',
      }, revision);
    });
  }

  private async handleRendererError(error: Error): Promise<void> {
    this.lastError = error.message;
    if (this.destroyed) return;
    console.info('[Anime4K] WebGPU stopped; attempting the configured fallback:', error.message);
    await this.transition(async revision => {
      const settings = this.currentSettings ?? await getSettings();
      if (!this.isTransitionCurrent(revision)) return;
      const reason = classifyFallbackReason(error);
      await this.switchToNative(reason, settings, {
        blockedMessage: error.message || 'The video frame cannot be processed with WebGPU.',
        fallbackErrorMessage: 'Video frames cannot be processed on this site.',
      }, revision);
    });
  }

  private handleStats(stats: RenderStats): void {
    this.lastStats = stats;
    if (this.currentSettings?.statsEnabled) this.overlay.setStats(stats);
    else this.overlay.setStats(null);
    this.feedAutoCap(stats);
  }

  private get effectiveAutoCap(): RealEsrganCapHeight | null {
    return this.autoCap?.effectiveCap ?? null;
  }

  public e2eInjectOverloadStats(): number | null {
    if (typeof __ANIME4K_E2E__ === 'undefined' || !__ANIME4K_E2E__) return null;
    this.handleStats({
      fps: 24,
      renderMs: 60,
      droppedFrames: 0,
      warning: true,
      realesrgan: {
        readbackMs: 5, inferMs: 50, composeMs: 2, runnerPct: 100, gpuComposePct: 0, nativePct: 100,
        count: 12, enhancedFps: 10,
      },
      frameBudgetMs: 1000 / 24,
    });
    return this.effectiveAutoCap;
  }

  public e2eLastStats(): RenderStats['realesrgan'] {
    if (typeof __ANIME4K_E2E__ === 'undefined' || !__ANIME4K_E2E__) return undefined;
    return this.lastStats?.realesrgan;
  }

  public updateSettings(newSettings: Anime4KWebExtSettings): Promise<void> {
    return this.transitions.enqueue(() => this.applySettings(newSettings)).catch((error: unknown) => {
      this.lastError = error instanceof Error ? error.message : String(error);
      throw error;
    });
  }

  private async applySettings(newSettings: Anime4KWebExtSettings): Promise<void> {
    if (this.destroyed) return;
    const processingEnabled = isProcessingEnabled(newSettings.mode, newSettings.frameGenerationEnabled);
    const selectedBackend = this.selectBackend(newSettings);
    if (processingEnabled) assertBackendCompatibility(selectedBackend);
    const previousSettings = this.currentSettings;
    const previousModeId = this.currentModeId;
    this.currentSettings = newSettings;
    this.currentModeId = processingEnabled ? MODE_TO_ID[newSettings.mode] : null;
    this.applyStatsSettings(newSettings, previousSettings);
    this.applyAutoFullscreenMarker(newSettings);

    if (previousSettings && !pipelineSettingsChanged(previousSettings, newSettings)
        && previousSettings.extensionEnabled === newSettings.extensionEnabled
        && previousSettings.autoFullscreenEnabled === newSettings.autoFullscreenEnabled) return;

    if (!processingEnabled) {
      await this.applyDisabledSettings();
      return;
    }
    if (!this.renderer && !this.transitions.isNativeActive) {
      await this.startWhenIdle();
      return;
    }
    if (this.transitions.isNativeActive) {
      if (selectedBackend === 'native') {
        await this.updateActiveNativeConfiguration(newSettings, previousSettings, previousModeId);
        return;
      }
      await this.switchActiveNativeToWebGPU(newSettings, selectedBackend);
      return;
    }
    if (!this.renderer) return;
    if (selectedBackend === 'native') {
      await this.switchActiveWebGPUToNative(newSettings);
      return;
    }
    await this.reconfigureActiveRenderer(newSettings, previousSettings, previousModeId);
  }

  private async applyDisabledSettings(): Promise<void> {
    this.automaticSession = false;
    if (this.renderer || this.transitions.isNativeActive || this.transitions.isStarting
        || this.native.hasPendingFallback(this.videoId)) await this.stopEnhancement();
    else {
      this.video.removeAttribute(ANIME4K_APPLIED_ATTR);
      this.fullscreenLayout.exit();
    }
  }

  private async startWhenIdle(): Promise<void> {
    if (this.transitions.isStarting || this.native.hasPendingFallback(this.videoId)) {
      await this.stopEnhancement();
      if (this.destroyed) return;
    }
    this.scheduleReconcile(FULLSCREEN_RECONCILE_IMMEDIATE_MS);
  }

  private async updateActiveNativeConfiguration(newSettings: Anime4KWebExtSettings, previousSettings: Anime4KWebExtSettings | null, previousModeId: string | null): Promise<void> {
    const revision = this.beginTransition();
    try {
      const response = await this.native.updateConfiguration({
        ...(this.nativeSessionId ? { sessionId: this.nativeSessionId } : {}),
        videoId: this.videoId,
        configuration: {
          mode: newSettings.mode,
          quality: newSettings.quality,
          frameGenerationEnabled: newSettings.frameGenerationEnabled,
        },
      });
      if (!this.isTransitionCurrent(revision)) return;
      if (!response.ok) {
        throw new Error(response.message || 'The native renderer could not apply the selected configuration.');
      }
      if (this.nativeSessionId === null) {
        throw new Error('The native renderer stopped during the configuration update.');
      }
      this.transitions.markNativeActive();
    } catch (error) {
      if (!this.isTransitionCurrent(revision)) return;
      if (this.nativeSessionId !== null) this.transitions.markNativeActive();
      this.restoreSettings(previousSettings, previousModeId);
      throw error;
    }
  }

  private async switchActiveNativeToWebGPU(newSettings: Anime4KWebExtSettings, selectedBackend: SelectedBackend): Promise<void> {
    const revision = this.beginTransition();
    const nativeSessionId = this.nativeSessionId;
    this.transitions.armNativeSwitch(revision, nativeSessionId);
    this.resetNativeObserver();
    this.overlay.setStats(null);
    try {
      await this.native.stop(
        nativeSessionId ? { sessionId: nativeSessionId, videoId: this.videoId } : { videoId: this.videoId },
      );
      if (!this.isTransitionCurrent(revision)) return;

      if (selectedBackend !== 'webgpu') {
        throw new Error('WebGPU is unavailable. Select Auto or Native instead.');
      }

      const claim = await this.native.claim(this.videoId);
      if (!this.isTransitionCurrent(revision)) return;
      if (!claim.ok) throw new Error(claim.message || 'Anime4K could not reclaim the active video.');
      if (!await this.initRenderer(newSettings, revision)) return;
      if (!this.isTransitionCurrent(revision)) return;
      if (!await this.claimActiveSlot(revision)) return;
      this.commitActiveSlot();
      return;
    } catch (error) {
      if (!this.isTransitionCurrent(revision)) return;
      await this.stopEnhancement({ stopNative: this.transitions.isNativeActive });
      if (!this.destroyed) {
        showEnhancementNotification(error instanceof Error ? error.message : 'The backend could not be changed.');
      }
      throw error;
    } finally {
      this.transitions.clearNativeSwitch(revision);
    }
  }

  private async switchActiveWebGPUToNative(newSettings: Anime4KWebExtSettings): Promise<void> {
    await this.switchToNative('native-selected', newSettings, {
      fallbackErrorMessage: 'The native renderer could not be started.',
      throwOnFailure: true,
    });
  }

  private async reconfigureActiveRenderer(newSettings: Anime4KWebExtSettings, previousSettings: Anime4KWebExtSettings | null, previousModeId: string | null): Promise<void> {
    const targetDimensions = calculateAutoTargetDimensions(this.video);
    const renderer = this.renderer;
    if (!renderer) return;
    try {
      await renderer.updateConfiguration({
        effects: getEffectsForPreset(newSettings.mode, newSettings.quality,
          this.effectiveAutoCap ?? newSettings.realesrganCapHeight),
        targetDimensions,
        frameGenerationEnabled: newSettings.frameGenerationEnabled,
      });
    } catch (error) {
      this.restoreSettings(previousSettings, previousModeId);
      if (this.renderer === renderer && renderer.isDestroyed()) await this.stopEnhancement({ stopNative: false });
      throw error;
    }
  }

  private restoreSettings(previousSettings: Anime4KWebExtSettings | null, previousModeId: string | null): void {
    this.currentSettings = previousSettings;
    this.currentModeId = previousModeId;
    this.applyAutoFullscreenMarker(previousSettings);
  }

  public isActive(): boolean {
    return this.transitions.isActive;
  }

  public getDiagnostics(): VideoDiagnostics {
    const settings = this.currentSettings;
    const stats = this.lastStats;
    const canvas = this.overlay.getCanvas();
    const presentation = this.transitions.isStarting ? 'starting'
      : this.transitions.isNativeActive ? 'native-windows'
        : this.transitions.isWebGPUActive ? 'webgpu' : 'idle';
    let inference: VideoDiagnostics['inference'] = 'none';
    if (this.transitions.isActive && settings && settings.mode !== 'OFF') {
      if (settings.mode !== 'REALESRGAN') inference = 'anime4k';
      else if (this.transitions.isNativeActive) inference = 'native-windows';
      else if (!stats?.realesrgan) inference = 'pending';
      else if (stats.realesrgan.nativePct > 0) inference = 'native-vulkan';
      else if (stats.realesrgan.runnerPct > 0) inference = 'webgpu-worker';
      else inference = 'wasm';
    }
    return {
      presentation, inference,
      mode: settings?.mode ?? null,
      quality: settings?.quality ?? null,
      source: { width: this.video.videoWidth, height: this.video.videoHeight },
      output: this.transitions.isWebGPUActive && canvas.width > 0 && canvas.height > 0
        ? { width: canvas.width, height: canvas.height } : null,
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
    this.clearAutoTargetUpdate();
    this.clearReconcileDebounce();
    this.video.removeAttribute(ANIME4K_APPLIED_ATTR);
    this.video.removeAttribute(ANIME4K_FULLSCREEN_AUTO_ATTR);
  }

  public async reattach(newVideo: HTMLVideoElement): Promise<void> {
    if (this.destroyed) return;
    this.clearAutoTargetUpdate();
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
    const renderer = this.renderer;
    if (renderer) {
      try {
        await renderer.updateVideoSource(newVideo);
      } catch (error) {
        if (this.destroyed || this.renderer !== renderer) return;
        await this.handleRendererError(
          error instanceof Error ? error : new Error('The replacement video frame could not be processed.'),
        );
      }
    }
    if (this.destroyed) return;
    if (this.renderer || this.transitions.isNativeActive) this.video.setAttribute(ANIME4K_APPLIED_ATTR, 'true');
    this.scheduleReconcile(FULLSCREEN_RECONCILE_IMMEDIATE_MS);
  }

  public destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.transitions.invalidate();
    void this.stopEnhancement().catch(error => {
      console.warn('[Anime4K] Failed to finish enhancement cleanup:', error);
    });
    this.transitions.destroy();
    this.video.removeEventListener('encrypted', this.encryptedHandler);
    this.targetResizeObserver.disconnect();
    this.events?.dispose();
    this.videoEvents.dispose();
    this.unsubscribeFullscreenContext();
    this.clearAutoTargetUpdate();
    this.clearReconcileDebounce();
    this.clearNativeSession();
    this.overlay.destroy();
    this.fullscreenLayout.exit();
    if (this.video.dataset.anime4kVideoId === this.videoId) delete this.video.dataset.anime4kVideoId;
    this.video.removeAttribute(ANIME4K_FULLSCREEN_AUTO_ATTR);
  }

  private armFirstFrameWatchdog(): void {
    if (this.firstFrameWatchdogFired || this.destroyed) return;
    this.disarmFirstFrameWatchdog();
    this.firstFrameWatchdogTimer = window.setTimeout(() => {
      this.firstFrameWatchdogTimer = undefined;
      if (this.destroyed || this.firstFrameWatchdogFired) return;
      if (this.transitions.isNativeActive) return;
      if (!this.renderer) return;
      if (this.video.getAttribute(ANIME4K_APPLIED_ATTR) !== 'true') return;
      if (this.overlay.isCanvasVisible) return;
      if (this.video.paused || this.video.ended || document.hidden) {
        this.armFirstFrameWatchdog();
        return;
      }
      this.firstFrameWatchdogFired = true;
      console.warn('[Anime4K] First frame never presented; restarting enhancement once.');
      void this.stopEnhancement()
        .then(() => { if (!this.destroyed) return this.startEnhancement(); })
        .catch(error => {
          console.warn('[Anime4K] First-frame watchdog restart failed:', error);
        });
    }, 8000);
  }

  private disarmFirstFrameWatchdog(): void {
    if (this.firstFrameWatchdogTimer !== undefined) {
      window.clearTimeout(this.firstFrameWatchdogTimer);
      this.firstFrameWatchdogTimer = undefined;
    }
  }

  public async stopEnhancement(options: { stopNative?: boolean; releaseClaim?: boolean } = {}): Promise<void> {
    return this.transition(async () => {
      await this.doStopEnhancement(options);
    });
  }

  private async doStopEnhancement(options: { stopNative?: boolean; releaseClaim?: boolean }): Promise<void> {
    const { stopNative = true, releaseClaim = true } = options;
    this.disarmFirstFrameWatchdog();
    const wasNativeActive = this.transitions.isNativeActive;
    const nativeSessionId = this.nativeSessionId;
    this.transitions.invalidateReconcile();
    this.clearReconcileDebounce();
    this.releaseWebGPUResources();
    this.resetEnhancementState();
    this.transitions.clearNativeSwitch();
    this.overlay.hideCanvas();
    this.fullscreenLayout.exit();
    this.video.removeAttribute(ANIME4K_APPLIED_ATTR);
    this.releaseActiveEnhancer();
    if (releaseClaim) {
      void this.native.release(this.videoId);
    }

    if ((stopNative && wasNativeActive) || this.native.hasPendingFallback(this.videoId)) {
      try {
        await this.native.stop(
          nativeSessionId ? { sessionId: nativeSessionId, videoId: this.videoId } : { videoId: this.videoId },
        );
      } catch (error) {
        console.warn('[Anime4K] Failed to stop native renderer:', error);
      }
    }
  }

  private applyAutoFullscreenMarker(settings: Anime4KWebExtSettings | null): void {
    if (shouldMarkAutoFullscreen(settings) && !this.destroyed) {
      this.video.setAttribute(ANIME4K_FULLSCREEN_AUTO_ATTR, 'true');
    } else {
      this.video.removeAttribute(ANIME4K_FULLSCREEN_AUTO_ATTR);
    }
  }

  private scheduleReconcile(delay = FULLSCREEN_RECONCILE_DELAY_MS): void {
    if (this.destroyed) return;
    const revision = this.transitions.beginReconcile();
    if (this.reconcileDebounceTimer) window.clearTimeout(this.reconcileDebounceTimer);
    this.reconcileDebounceTimer = window.setTimeout(() => {
      this.reconcileDebounceTimer = undefined;
      void this.transitions.enqueue(() => this.reconcileFullscreen(revision));
    }, delay);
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
      console.info('[Anime4K] Could not load settings for fullscreen reconcile:', error instanceof Error ? error.message : String(error));
      return;
    }
    if (this.destroyed || !this.transitions.isReconcileCurrent(revision)) return;
    this.currentSettings = settings;
    const processingEnabled = isProcessingEnabled(settings.mode, settings.frameGenerationEnabled);
    this.applyAutoFullscreenMarker(settings);
    const preferredFullscreenVideo = fullscreenContext.preferredVideo() === this.video;
    const explicitContext = fullscreenContext.hasContext(this.video);
    const playerFullscreenSignal = fullscreenContext.hasPlayerSignal(this.video);
    if (!explicitContext && !playerFullscreenSignal) this.nativeRetryBlocked = false;
    const shouldRun = processingEnabled
      && preferredFullscreenVideo
      && (explicitContext || playerFullscreenSignal)
      && !this.nativeRetryBlocked;

    if (shouldRun) {
      if (this.renderer || this.transitions.isNativeActive) this.fullscreenLayout.enter();
      if (settings.autoFullscreenEnabled
          && this.renderer === null && !this.transitions.isNativeActive && !this.transitions.isStarting
          && !this.native.hasActiveFallback(this.videoId)) {
        this.fullscreenLayout.enter();
        this.automaticSession = true;
        await this.startEnhancement(settings);
        if (this.renderer === null && !this.transitions.isNativeActive) {
          this.automaticSession = false;
          this.fullscreenLayout.exit();
        }
      }
      return;
    }

    if (this.automaticSession || this.renderer || this.transitions.isNativeActive
        || this.transitions.isStarting || this.native.hasPendingFallback(this.videoId)) {
      this.automaticSession = false;
      await this.stopEnhancement();
    }
  }

  private beginNativeSession(sessionId: string): void {
    this.nativeSessionId = sessionId;
    this.startNativePlaybackHeartbeat();
  }

  private clearNativeSession(): void {
    this.nativeSessionId = null;
    this.stopNativePlaybackHeartbeat();
  }

  private resetNativeObserver(): void {
    this.clearNativeSession();
    this.nativeOverloadTracker.reset();
    this.lastDroppedFrames = 0;
  }

  private handleNativeSessionEvent(event: Event): void {
    if (this.destroyed) return;
    const detail = (event as CustomEvent<Record<string, unknown>>).detail;
    if (!detail || typeof detail.type !== 'string') return;
    if (!matchesExpectedNativeEvent(this.nativeSessionId, detail.sessionId)
      && !this.transitions.abandonsNativeSwitch(detail.sessionId)) return;
    if (blocksNativeRetry(detail)) this.nativeRetryBlocked = true;
    if (detail.type === 'metrics') {
      this.handleNativeMetrics(detail);
      return;
    }
    const state = detail.state;
    const ended = detail.type === 'stopped'
      || detail.type === 'error'
      || detail.type === 'status' && (state === 'stopped' || state === 'failed');
    if (!ended) return;
    const retryCaptureAfterFailedExit = detail.type === 'stopped'
      && detail.reason === 'capture_window_closed'
      && fullscreenContext.hasContext(this.video);
    if (this.transitions.isAbandonedSwitchCurrent()) {
      this.transitions.markIdle();
      this.clearNativeSession();
      return;
    }
    this.handleNativeSessionEnded({
      message: (detail.type === 'error' || state === 'failed') && typeof detail.message === 'string'
        ? detail.message
        : null,
      retryCaptureAfterFailedExit,
    });
    if (retryCaptureAfterFailedExit) this.scheduleReconcile(FULLSCREEN_RECONCILE_RETRY_MS);
  }

  private handleNativeMetrics(detail: Record<string, unknown>): void {
    if (!this.transitions.isNativeActive) return;
    const fps = Number(detail.fps) || 0;
    const renderMs = Number(detail.frameTimeMs) || 0;
    const droppedFrames = Number(detail.droppedFrames) || 0;
    const budgetMs = 1000 / Math.max(24, fps || 24);
    const now = performance.now();
    const performanceWarning = this.nativeOverloadTracker.recordSample(
      renderMs > budgetMs || droppedFrames > this.lastDroppedFrames,
      now,
    );
    this.lastDroppedFrames = droppedFrames;
    this.handleStats({
      fps,
      renderMs,
      droppedFrames,
      warning: performanceWarning,
    });
  }

  private startNativePlaybackHeartbeat(): void {
    this.stopNativePlaybackHeartbeat();
    if (!this.transitions.isNativeActive || this.destroyed) return;
    void this.sendNativePlaybackState();
    this.nativePlaybackTimer = window.setInterval(() => void this.sendNativePlaybackState(), 1000);
  }

  private stopNativePlaybackHeartbeat(): void {
    if (this.nativePlaybackTimer !== undefined) {
      window.clearInterval(this.nativePlaybackTimer);
      this.nativePlaybackTimer = undefined;
    }
  }

  private async sendNativePlaybackState(): Promise<void> {
    if (!this.transitions.isNativeActive || this.destroyed) return;
    if (this.nativeSessionId === null) return;
    const video = this.video;
    await this.native.sendPlaybackState({
      sessionId: this.nativeSessionId,
      videoId: this.videoId,
      playbackActive: !video.paused && !video.ended,
      mediaTime: Number.isFinite(video.currentTime) ? Math.max(0, video.currentTime) : 0,
    });
  }

  private applyStatsSettings(settings: Anime4KWebExtSettings, previous: Anime4KWebExtSettings | null = null): void {
    this.overlay.setStats(settings.statsEnabled ? this.lastStats : null);
    if (pipelineSettingsChanged(previous, settings)) {
      if (settings.mode === 'REALESRGAN') this.autoCap?.reset(settings.realesrganCapHeight, performance.now());
      else this.autoCap = null;
    }
  }

  private scheduleAutoTargetUpdate(): void {
    if (this.renderer === null || this.destroyed) return;
    if (this.targetUpdateTimer) window.clearTimeout(this.targetUpdateTimer);
    this.targetUpdateTimer = window.setTimeout(() => void this.refreshAutoTarget(), AUTO_TARGET_REFRESH_DELAY_MS);
  }

  private clearAutoTargetUpdate(): void {
    if (this.targetUpdateTimer) {
      window.clearTimeout(this.targetUpdateTimer);
      this.targetUpdateTimer = undefined;
    }
  }

  private feedAutoCap(stats: RenderStats): void {
    const settings = this.currentSettings;
    if (settings?.mode !== 'REALESRGAN' || this.renderer === null || !this.transitions.isWebGPUActive) return;
    this.autoCap ??= new RealEsrganAutoCap(settings.realesrganCapHeight);
    const step = this.autoCap.onStats({
      warning: stats.warning,
      inferMs: stats.realesrgan?.inferMs ?? null,
      frameBudgetMs: stats.frameBudgetMs ?? null,
      now: performance.now(),
    });
    if (step !== null) void this.transitions.enqueue(() => this.applyAutoCapStep(step));
  }

  private async applyAutoCapStep(cap: RealEsrganCapHeight): Promise<void> {
    const renderer = this.renderer;
    const settings = this.currentSettings;
    if (this.destroyed || !renderer || !settings || settings.mode !== 'REALESRGAN') return;
    if (!this.autoCap || this.autoCap.effectiveCap !== cap) return;
    const targetDimensions = calculateAutoTargetDimensions(this.video);
    const canvas = this.overlay.getCanvas();
    if (canvas.width !== targetDimensions.width || canvas.height !== targetDimensions.height) {
      canvas.width = targetDimensions.width;
      canvas.height = targetDimensions.height;
    }
    try {
      await renderer.updateConfiguration({
        effects: getEffectsForPreset(settings.mode, settings.quality, cap),
        targetDimensions,
        frameGenerationEnabled: settings.frameGenerationEnabled,
      });
    } catch (error) {
      this.autoCap?.reset(settings.realesrganCapHeight, performance.now());
      if (!this.destroyed && this.renderer === renderer) {
        await this.handleRendererError(error as Error);
      }
      return;
    }
    console.info(formatRealEsrganError(REALESRGAN_ERROR_CODES.AUTO_CAP_STEP,
      `RealESRGAN auto-cap -> ${cap}p (sustained ${cap < settings.realesrganCapHeight ? 'overload' : 'headroom'})`));
  }

  private async refreshAutoTarget(): Promise<void> {
    const renderer = this.renderer;
    const settings = this.currentSettings;
    if (!renderer || !settings || this.destroyed) return;
    const targetDimensions = calculateAutoTargetDimensions(this.video);
    const canvas = this.overlay.getCanvas();
    if (canvas.width === targetDimensions.width && canvas.height === targetDimensions.height) return;
    try {
      await renderer.updateConfiguration({
        effects: getEffectsForPreset(settings.mode, settings.quality, this.effectiveAutoCap ?? settings.realesrganCapHeight),
        targetDimensions,
        frameGenerationEnabled: settings.frameGenerationEnabled,
      });
    } catch (error) {
      if (!this.destroyed && this.renderer === renderer) {
        await this.handleRendererError(error as Error);
      }
    }
  }

  private releaseWebGPUResources(): void {
    const renderer = this.renderer;
    this.renderer = null;
    this.autoCap = null;
    this.lastStats = null;
    renderer?.destroy();
  }

  private resetEnhancementState(): void {
    this.transitions.markIdle();
    this.resetNativeObserver();
    this.currentModeId = null;
    this.overlay.setStats(null);
    this.automaticSession = false;
  }

  private releaseActiveEnhancer(): void {
    if (VideoEnhancer.activeEnhancer === this) VideoEnhancer.activeEnhancer = null;
  }

}
