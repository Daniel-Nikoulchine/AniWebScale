import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EnhancerNativeObserver } from '../src/core/enhancer-native-observer';
import { EnhancerTransition } from '../src/core/enhancer-transition';
import { fullscreenContext } from '../src/core/fullscreen-context';
import type { NativeSessionClient } from '../src/core/native-session-client';
import { FakeVideo } from './enhancer-harness';

function createHarness() {
  const video = new FakeVideo();
  const transitions = new EnhancerTransition();
  const sendPlaybackState = vi.fn(async (_input: unknown) => undefined);
  const handleStats = vi.fn();
  const handleSessionEnded = vi.fn();
  const scheduleReconcile = vi.fn();
  const observer = new EnhancerNativeObserver({
    videoId: 'video-1',
    native: { sendPlaybackState } as unknown as NativeSessionClient,
    transitions,
    video: () => video.element,
    handleStats,
    handleSessionEnded,
    scheduleReconcile,
  });
  transitions.activate({ kind: 'native', sessionId: 's1' });
  observer.start();
  return {
    observer, transitions, sendPlaybackState, handleStats, handleSessionEnded, scheduleReconcile,
    fire: (detail: Record<string, unknown>) => observer.handleSessionEvent({ detail } as unknown as Event),
  };
}

describe('EnhancerNativeObserver', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('window', globalThis);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('sends an immediate playback heartbeat and repeats it until reset', async () => {
    const { observer, sendPlaybackState } = createHarness();
    expect(sendPlaybackState).toHaveBeenCalledExactlyOnceWith({
      sessionId: 's1',
      videoId: 'video-1',
      playbackActive: true,
      mediaTime: 1.5,
    });

    await Promise.resolve();
    vi.advanceTimersByTime(1000);
    await Promise.resolve();
    expect(sendPlaybackState).toHaveBeenCalledTimes(2);

    observer.reset();
    vi.advanceTimersByTime(3000);
    expect(sendPlaybackState).toHaveBeenCalledTimes(2);
  });

  it('keeps the heartbeat running while the renderer covers the page', async () => {
    vi.stubGlobal('document', { hidden: true, addEventListener: vi.fn(), removeEventListener: vi.fn() });
    const { observer, sendPlaybackState } = createHarness();
    await vi.advanceTimersByTimeAsync(3000);
    expect(sendPlaybackState).toHaveBeenCalledTimes(4);
    observer.reset();
  });

  it('records a metrics sample as render stats', () => {
    const { fire, handleStats } = createHarness();
    fire({ type: 'metrics', sessionId: 's1', fps: 30, frameTimeMs: 10, droppedFrames: 2 });
    expect(handleStats).toHaveBeenCalledWith({ fps: 30, renderMs: 10, droppedFrames: 2, warning: false });
  });

  it('warns once a native overload is sustained and forgets it on restart', () => {
    const { fire, handleStats, observer } = createHarness();
    const overloaded = { type: 'metrics', sessionId: 's1', fps: 30, frameTimeMs: 80, droppedFrames: 0 };
    fire(overloaded);
    vi.advanceTimersByTime(2000);
    fire(overloaded);
    expect(handleStats).toHaveBeenLastCalledWith(expect.objectContaining({ warning: true }));

    observer.start();
    fire(overloaded);
    expect(handleStats).toHaveBeenLastCalledWith(expect.objectContaining({ warning: false }));
  });

  it('ignores events without an active session and events of other sessions', () => {
    const { fire, handleStats, handleSessionEnded, transitions } = createHarness();
    fire({ type: 'metrics', sessionId: 'other', fps: 30, frameTimeMs: 10, droppedFrames: 0 });
    fire({ type: 'stopped', sessionId: 'other' });

    transitions.release();
    fire({ type: 'metrics', sessionId: 's1', fps: 30, frameTimeMs: 10, droppedFrames: 0 });
    fire({ type: 'stopped', sessionId: 's1' });

    expect(handleStats).not.toHaveBeenCalled();
    expect(handleSessionEnded).not.toHaveBeenCalled();
  });

  it('reports a terminal event and surfaces its message', () => {
    const { fire, handleSessionEnded, scheduleReconcile } = createHarness();
    fire({ type: 'error', sessionId: 's1', state: 'failed', message: 'host exploded' });
    expect(handleSessionEnded).toHaveBeenCalledWith({ message: 'host exploded' });
    expect(scheduleReconcile).not.toHaveBeenCalled();
  });

  it('retries a fullscreen reconcile after a capture-window close', () => {
    const { fire, handleSessionEnded, scheduleReconcile } = createHarness();
    vi.spyOn(fullscreenContext, 'hasContext').mockReturnValue(true);
    fire({ type: 'stopped', sessionId: 's1', reason: 'capture_window_closed' });
    expect(handleSessionEnded).toHaveBeenCalledWith({ message: null });
    expect(scheduleReconcile).toHaveBeenCalledWith(250);
  });

  it('blocks auto-retry on a protected-capture terminal event', () => {
    const { fire, observer } = createHarness();
    fire({ type: 'error', sessionId: 's1', code: 'protected_capture_blocked' });
    expect(observer.retryBlocked).toBe(true);
  });
});
