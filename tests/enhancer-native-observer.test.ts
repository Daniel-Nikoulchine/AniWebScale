import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VideoEnhancer } from '../src/core/video-enhancer';
import { EnhancerTransition } from '../src/core/enhancer-transition';
import { OverloadTracker } from '../src/core/render-stats';
import { fullscreenContext } from '../src/core/fullscreen-context';

function createHarness() {
  const video = { paused: false, ended: false, currentTime: 1.5 } as unknown as HTMLVideoElement;
  const sendPlaybackState = vi.fn(async (_input: unknown) => undefined);
  const recordStats = vi.fn();
  const onSessionTerminated = vi.fn();
  const scheduleReconcile = vi.fn();
  const enhancer = Object.create(VideoEnhancer.prototype) as any;
  enhancer.destroyed = false;
  enhancer.video = video;
  enhancer.videoId = 'video-1';
  enhancer.native = { sendPlaybackState };
  enhancer.transitions = new EnhancerTransition();
  enhancer.transitions.markNativeActive();
  enhancer.nativeSessionId = null;
  enhancer.nativePlaybackTimer = undefined;
  enhancer.nativeOverloadTracker = new OverloadTracker();
  enhancer.lastDroppedFrames = 0;
  enhancer.nativeRetryBlocked = false;
  enhancer.handleStats = recordStats;
  enhancer.handleNativeSessionEnded = onSessionTerminated;
  enhancer.scheduleReconcile = scheduleReconcile;
  return {
    enhancer,
    sendPlaybackState,
    recordStats,
    scheduleReconcile,
    onSessionTerminated,
    setNativeActive: (next: boolean) => {
      if (next) enhancer.transitions.markNativeActive();
      else enhancer.transitions.markIdle();
    },
    setDestroyed: (next: boolean) => { enhancer.destroyed = next; },
    setAbandoned: (current: boolean, id: string | null) => {
      if (id !== null) {
        const revision = enhancer.transitions.begin();
        enhancer.transitions.armNativeSwitch(revision, id);
        if (!current) enhancer.transitions.begin();
      }
    },
    fire: (detail: Record<string, unknown>) => enhancer.handleNativeSessionEvent({ detail } as unknown as Event),
  };
}

describe('VideoEnhancer native session events', () => {
  let setIntervalSpy: ReturnType<typeof vi.fn>;
  let clearIntervalSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    setIntervalSpy = vi.fn(() => 5);
    clearIntervalSpy = vi.fn();
    vi.stubGlobal('window', { setInterval: setIntervalSpy, clearInterval: clearIntervalSpy });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('tracks the session id and sends an immediate playback heartbeat', () => {
    const harness = createHarness();
    harness.enhancer.beginNativeSession('s1');

    expect(harness.enhancer.nativeSessionId).toBe('s1');
    expect(setIntervalSpy).toHaveBeenCalledOnce();
    expect(harness.sendPlaybackState).toHaveBeenCalledWith({
      sessionId: 's1',
      videoId: 'video-1',
      playbackActive: true,
      mediaTime: 1.5,
    });
  });

  it('stops the heartbeat and clears the session on clear', () => {
    const harness = createHarness();
    harness.enhancer.beginNativeSession('s1');
    harness.enhancer.clearNativeSession();
    expect(harness.enhancer.nativeSessionId).toBeNull();
    expect(clearIntervalSpy).toHaveBeenCalledWith(5);
  });

  it('records a metrics sample as render stats while native-active', () => {
    const harness = createHarness();
    harness.enhancer.beginNativeSession('s1');
    harness.fire({ type: 'metrics', sessionId: 's1', fps: 30, frameTimeMs: 10, droppedFrames: 2 });

    expect(harness.recordStats).toHaveBeenCalledWith({
      fps: 30,
      renderMs: 10,
      droppedFrames: 2,
      warning: false,
    });
  });

  it('ignores metrics while not native-active and events for other sessions', () => {
    const harness = createHarness();
    harness.enhancer.beginNativeSession('s1');

    harness.setNativeActive(false);
    harness.fire({ type: 'metrics', sessionId: 's1', fps: 30, frameTimeMs: 10, droppedFrames: 0 });
    expect(harness.recordStats).not.toHaveBeenCalled();

    harness.setNativeActive(true);
    harness.fire({ type: 'metrics', sessionId: 'other', fps: 30, frameTimeMs: 10, droppedFrames: 0 });
    expect(harness.recordStats).not.toHaveBeenCalled();
  });

  it('swallows the abandoned switch session terminal event without teardown', () => {
    const harness = createHarness();
    harness.setAbandoned(true, 'session-old');
    harness.fire({ type: 'stopped', sessionId: 'session-old' });

    expect(harness.enhancer.transitions.isBusy).toBe(false);
    expect(harness.enhancer.nativeSessionId).toBeNull();
    expect(harness.onSessionTerminated).not.toHaveBeenCalled();
  });

  it('reports a terminal event and surfaces its message', () => {
    const harness = createHarness();
    harness.enhancer.beginNativeSession('s1');
    harness.fire({ type: 'error', sessionId: 's1', state: 'failed', message: 'host exploded' });

    expect(harness.onSessionTerminated).toHaveBeenCalledWith({
      message: 'host exploded',
      retryCaptureAfterFailedExit: false,
    });
    expect(harness.scheduleReconcile).not.toHaveBeenCalled();
  });

  it('retries a fullscreen reconcile after a capture-window close', () => {
    const harness = createHarness();
    harness.enhancer.beginNativeSession('s1');
    const hasContext = vi.spyOn(fullscreenContext, 'hasContext').mockReturnValue(true);
    try {
      harness.fire({ type: 'stopped', sessionId: 's1', reason: 'capture_window_closed' });
    } finally {
      hasContext.mockRestore();
    }

    expect(harness.onSessionTerminated).toHaveBeenCalledWith({
      message: null,
      retryCaptureAfterFailedExit: true,
    });
    expect(harness.scheduleReconcile).toHaveBeenCalledWith(250);
  });

  it('blocks auto-retry on a protected-capture terminal event', () => {
    const harness = createHarness();
    harness.enhancer.beginNativeSession('s1');
    harness.fire({ type: 'error', sessionId: 's1', code: 'protected_capture_blocked' });

    expect(harness.enhancer.nativeRetryBlocked).toBe(true);
  });
});
