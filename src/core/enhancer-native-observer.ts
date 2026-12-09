import { blocksNativeRetry } from '../shared/native-retry';
import { matchesExpectedNativeEvent } from '../shared/native-session-recovery';
import type { RenderStats } from '../types';
import type { EnhancerTransition } from './enhancer-transition';
import type { NativeSessionClient } from './native-session-client';
import type { OverloadTracker } from './render-stats';
import { fullscreenContext } from './fullscreen-context';
import { FULLSCREEN_RECONCILE_RETRY_MS, type NativeSessionEnded } from './video-enhancer-shared';

interface EnhancerNativeObserverDeps {
  video: () => HTMLVideoElement;
  videoId: () => string;
  native: () => NativeSessionClient;
  transitions: () => EnhancerTransition;
  isDestroyed: () => boolean;
  handleStats: (stats: RenderStats) => void;
  handleSessionEnded: (ended: NativeSessionEnded) => void;
  scheduleReconcile: (delay?: number) => void;
  overloadTracker: () => OverloadTracker;
  lastDroppedFrames: () => number;
  setLastDroppedFrames: (value: number) => void;
  playbackTimer: () => number | undefined;
  setPlaybackTimer: (value: number | undefined) => void;
}

export class EnhancerNativeObserver {
  public nativeSessionId: string | null = null;
  public nativeRetryBlocked = false;

  constructor(private readonly deps: EnhancerNativeObserverDeps) {}

  public beginSession(sessionId: string): void {
    this.nativeSessionId = sessionId;
    this.startPlaybackHeartbeat();
  }

  public clearSession(): void {
    this.nativeSessionId = null;
    this.stopPlaybackHeartbeat();
  }

  public reset(): void {
    this.clearSession();
    this.deps.overloadTracker().reset();
    this.deps.setLastDroppedFrames(0);
  }

  public handleSessionEvent(event: Event): void {
    if (this.deps.isDestroyed()) return;
    const detail = (event as CustomEvent<Record<string, unknown>>).detail;
    if (!detail || typeof detail.type !== 'string') return;
    if (!matchesExpectedNativeEvent(this.nativeSessionId, detail.sessionId)
      && !this.deps.transitions().abandonsNativeSwitch(detail.sessionId)) return;
    if (blocksNativeRetry(detail)) this.nativeRetryBlocked = true;
    if (detail.type === 'metrics') {
      this.handleMetrics(detail);
      return;
    }
    const state = detail.state;
    const ended = detail.type === 'stopped'
      || detail.type === 'error'
      || detail.type === 'status' && (state === 'stopped' || state === 'failed');
    if (!ended) return;
    const retryCaptureAfterFailedExit = detail.type === 'stopped'
      && detail.reason === 'capture_window_closed'
      && fullscreenContext.hasContext(this.deps.video());
    if (this.deps.transitions().isAbandonedSwitchCurrent()) {
      this.deps.transitions().markIdle();
      this.clearSession();
      return;
    }
    this.deps.handleSessionEnded({
      message: (detail.type === 'error' || state === 'failed') && typeof detail.message === 'string'
        ? detail.message
        : null,
    });
    if (retryCaptureAfterFailedExit) this.deps.scheduleReconcile(FULLSCREEN_RECONCILE_RETRY_MS);
  }

  private handleMetrics(detail: Record<string, unknown>): void {
    if (!this.deps.transitions().isNativeActive) return;
    const fps = Number(detail.fps) || 0;
    const renderMs = Number(detail.frameTimeMs) || 0;
    const droppedFrames = Number(detail.droppedFrames) || 0;
    const budgetMs = 1000 / Math.max(24, fps || 24);
    const now = performance.now();
    const performanceWarning = this.deps.overloadTracker().recordSample(
      renderMs > budgetMs || droppedFrames > this.deps.lastDroppedFrames(),
      now,
    );
    this.deps.setLastDroppedFrames(droppedFrames);
    this.deps.handleStats({
      fps,
      renderMs,
      droppedFrames,
      warning: performanceWarning,
    });
  }

  private startPlaybackHeartbeat(): void {
    this.stopPlaybackHeartbeat();
    if (!this.deps.transitions().isNativeActive || this.deps.isDestroyed()) return;
    void this.sendPlaybackState();
    this.deps.setPlaybackTimer(window.setInterval(() => void this.sendPlaybackState(), 1000));
  }

  private stopPlaybackHeartbeat(): void {
    const timer = this.deps.playbackTimer();
    if (timer !== undefined) {
      window.clearInterval(timer);
      this.deps.setPlaybackTimer(undefined);
    }
  }

  private async sendPlaybackState(): Promise<void> {
    if (!this.deps.transitions().isNativeActive || this.deps.isDestroyed()) return;
    if (this.nativeSessionId === null) return;
    const video = this.deps.video();
    await this.deps.native().sendPlaybackState({
      sessionId: this.nativeSessionId,
      videoId: this.deps.videoId(),
      playbackActive: !video.paused && !video.ended,
      mediaTime: Number.isFinite(video.currentTime) ? Math.max(0, video.currentTime) : 0,
    });
  }
}
