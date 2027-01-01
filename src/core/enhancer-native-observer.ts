import { blocksNativeRetry } from '../shared/native-retry';
import { matchesExpectedNativeEvent } from '../shared/native-session-recovery';
import type { RenderStats } from '../types';
import type { EnhancerTransition } from './enhancer-transition';
import type { NativeSessionClient } from './native-session-client';
import { OverloadTracker } from './render-stats';
import { fullscreenContext } from './fullscreen-context';
import { FULLSCREEN_RECONCILE_RETRY_MS, type NativeSessionEnded } from './video-enhancer-shared';
import { EventScope } from '../shared/event-scope';

const PLAYBACK_HEARTBEAT_MS = 1000;

interface EnhancerNativeObserverDeps {
  videoId: string;
  native: NativeSessionClient;
  transitions: EnhancerTransition;
  video: () => HTMLVideoElement;
  handleStats: (stats: RenderStats) => void;
  handleSessionEnded: (ended: NativeSessionEnded) => void;
  scheduleReconcile: (delay: number) => void;
}

export class EnhancerNativeObserver {
  public retryBlocked = false;
  private readonly overloadTracker = new OverloadTracker();
  private lastDroppedFrames = 0;
  private playbackTimer: number | undefined = undefined;
  private readonly events = new EventScope();
  private sendingPlayback = false;
  private queuedPlaybackForce = false;
  private readonly requestPlaybackState = (): void => { void this.sendPlaybackState(true); };

  constructor(private readonly deps: EnhancerNativeObserverDeps) {}

  public start(): void {
    this.reset();
    const video = this.deps.video();
    for (const event of ['play', 'pause', 'seeking', 'seeked', 'ended', 'ratechange']) {
      this.events.on(video, event, this.requestPlaybackState);
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.requestPlaybackState);
    }
    void this.sendPlaybackState(true);
    this.playbackTimer = window.setInterval(() => void this.sendPlaybackState(false), PLAYBACK_HEARTBEAT_MS);
  }

  public reset(): void {
    if (this.playbackTimer !== undefined) window.clearInterval(this.playbackTimer);
    this.playbackTimer = undefined;
    this.events.dispose();
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.requestPlaybackState);
    }
    this.sendingPlayback = false;
    this.queuedPlaybackForce = false;
    this.overloadTracker.reset();
    this.lastDroppedFrames = 0;
  }

  public readonly handleSessionEvent = (event: Event): void => {
    const detail = (event as CustomEvent<Record<string, unknown>>).detail;
    if (!detail || typeof detail.type !== 'string') return;
    if (!matchesExpectedNativeEvent(this.deps.transitions.nativeSessionId, detail.sessionId)) return;
    if (blocksNativeRetry(detail)) this.retryBlocked = true;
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
    this.deps.handleSessionEnded({
      message: (detail.type === 'error' || state === 'failed') && typeof detail.message === 'string'
        ? detail.message
        : null,
    });
    if (retryCaptureAfterFailedExit) this.deps.scheduleReconcile(FULLSCREEN_RECONCILE_RETRY_MS);
  };

  private handleMetrics(detail: Record<string, unknown>): void {
    const fps = Number(detail.fps) || 0;
    const renderMs = Number(detail.frameTimeMs) || 0;
    const droppedFrames = Number(detail.droppedFrames) || 0;
    const budgetMs = 1000 / Math.max(24, fps || 24);
    const warning = this.overloadTracker.recordSample(
      renderMs > budgetMs || droppedFrames > this.lastDroppedFrames,
      performance.now(),
    );
    this.lastDroppedFrames = droppedFrames;
    this.deps.handleStats({ fps, renderMs, droppedFrames, warning });
  }

  private async sendPlaybackState(force: boolean): Promise<void> {
    const sessionId = this.deps.transitions.nativeSessionId;
    if (sessionId === null) return;
    const video = this.deps.video();
    const playbackActive = !video.paused && !video.ended;
    if (!force && !playbackActive) return;
    if (this.sendingPlayback) {
      this.queuedPlaybackForce ||= force;
      return;
    }
    this.sendingPlayback = true;
    try {
      await this.deps.native.sendPlaybackState({
        sessionId,
        videoId: this.deps.videoId,
        playbackActive,
        mediaTime: Number.isFinite(video.currentTime) ? Math.max(0, video.currentTime) : 0,
      });
    } finally {
      this.sendingPlayback = false;
      if (this.queuedPlaybackForce) {
        this.queuedPlaybackForce = false;
        void this.sendPlaybackState(true);
      }
    }
  }
}
