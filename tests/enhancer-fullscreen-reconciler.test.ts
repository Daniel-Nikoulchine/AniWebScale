import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VideoEnhancer, shouldMarkAutoFullscreen } from '../src/core/video-enhancer';
import { EnhancerTransition } from '../src/core/enhancer-transition';
import { fullscreenContext } from '../src/core/fullscreen-context';
import { ANIME4K_FULLSCREEN_AUTO_ATTR } from '../src/constants';
import { DEFAULT_SETTINGS } from '../src/utils/settings';

function createHarness() {
  const video = {
    isConnected: true,
    setAttribute: vi.fn(),
    removeAttribute: vi.fn(),
  } as unknown as HTMLVideoElement;
  const enterLayout = vi.fn();
  const exitLayout = vi.fn();
  const start = vi.fn(async () => undefined);
  const stop = vi.fn(async () => undefined);
  let activeFallback = false;
  let pendingFallback = false;
  const enhancer = Object.create(VideoEnhancer.prototype) as any;
  enhancer.destroyed = false;
  enhancer.video = video;
  enhancer.videoId = 'video-1';
  enhancer.currentSettings = { ...DEFAULT_SETTINGS, autoFullscreenEnabled: true };
  enhancer.renderer = null;
  enhancer.transitions = new EnhancerTransition();
  enhancer.native = {
    hasActiveFallback: vi.fn(() => activeFallback),
    hasPendingFallback: vi.fn(() => pendingFallback),
  };
  enhancer.fullscreenLayout = { enter: enterLayout, exit: exitLayout };
  enhancer.startEnhancement = start;
  enhancer.stopEnhancement = stop;
  enhancer.reconcileDebounceTimer = undefined;
  enhancer.automaticSession = false;
  enhancer.nativeRetryBlocked = false;
  return {
    enhancer,
    video,
    setSettings: (next: typeof enhancer.currentSettings) => { enhancer.currentSettings = next; },
    setRenderer: (next: boolean) => { enhancer.renderer = next ? {} : null; },
    setNative: (next: boolean) => {
      if (next) enhancer.transitions.markNativeActive();
      else enhancer.transitions.markIdle();
    },
    setStarting: (next: boolean) => {
      if (next) enhancer.transitions.begin();
      else enhancer.transitions.markIdle();
    },
    setActiveFallback: (next: boolean) => { activeFallback = next; },
    setPendingFallback: (next: boolean) => { pendingFallback = next; },
    setDestroyed: (next: boolean) => { enhancer.destroyed = next; },
    nextToken: () => enhancer.transitions.beginReconcile(),
    enterLayout,
    exitLayout,
    start,
    stop,
  };
}

describe('shouldMarkAutoFullscreen', () => {
  it('requires opted-in automation and an enabled processing mode', () => {
    expect(shouldMarkAutoFullscreen(null)).toBe(false);
    expect(shouldMarkAutoFullscreen({ ...DEFAULT_SETTINGS, autoFullscreenEnabled: true, mode: 'A' })).toBe(true);
    expect(shouldMarkAutoFullscreen({ ...DEFAULT_SETTINGS, autoFullscreenEnabled: false, mode: 'A' })).toBe(false);
    expect(shouldMarkAutoFullscreen({ ...DEFAULT_SETTINGS, autoFullscreenEnabled: true, mode: 'OFF' })).toBe(false);
    expect(shouldMarkAutoFullscreen({
      ...DEFAULT_SETTINGS, autoFullscreenEnabled: true, mode: 'OFF', frameGenerationEnabled: true,
    })).toBe(true);
  });
});

describe('VideoEnhancer fullscreen reconcile', () => {
  beforeEach(() => {
    vi.stubGlobal('window', {
      setTimeout: vi.fn(() => 11),
      clearTimeout: vi.fn(),
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('applies and clears the auto-fullscreen marker', () => {
    const harness = createHarness();
    harness.enhancer.applyAutoFullscreenMarker({ ...DEFAULT_SETTINGS, autoFullscreenEnabled: true, mode: 'A' });
    expect(harness.video.setAttribute).toHaveBeenCalledWith(ANIME4K_FULLSCREEN_AUTO_ATTR, 'true');

    harness.enhancer.applyAutoFullscreenMarker({ ...DEFAULT_SETTINGS, autoFullscreenEnabled: false, mode: 'A' });
    expect(harness.video.removeAttribute).toHaveBeenCalledWith(ANIME4K_FULLSCREEN_AUTO_ATTR);
  });

  it('clears the marker after destroy even for an enabled config', () => {
    const harness = createHarness();
    harness.setDestroyed(true);
    harness.enhancer.applyAutoFullscreenMarker({ ...DEFAULT_SETTINGS, autoFullscreenEnabled: true, mode: 'A' });
    expect(harness.video.setAttribute).not.toHaveBeenCalled();
    expect(harness.video.removeAttribute).toHaveBeenCalledWith(ANIME4K_FULLSCREEN_AUTO_ATTR);
  });

  it('debounces reconciles and clearReconcileDebounce cancels the pending one', () => {
    const harness = createHarness();
    harness.enhancer.scheduleReconcile();
    expect(window.setTimeout).toHaveBeenCalledOnce();
    expect(harness.enhancer.reconcileDebounceTimer).toBe(11);

    harness.enhancer.clearReconcileDebounce();
    expect(window.clearTimeout).toHaveBeenCalledWith(11);
    expect(harness.enhancer.reconcileDebounceTimer).toBeUndefined();
  });

  it('stops a live session when the fullscreen context is gone', async () => {
    const harness = createHarness();
    harness.setRenderer(true);
    const hasContext = vi.spyOn(fullscreenContext, 'hasContext').mockReturnValue(false);
    const hasSignal = vi.spyOn(fullscreenContext, 'hasPlayerSignal').mockReturnValue(false);
    try {
      await harness.enhancer.reconcileFullscreen(harness.nextToken());
    } finally {
      hasContext.mockRestore();
      hasSignal.mockRestore();
    }
    expect(harness.stop).toHaveBeenCalledOnce();
    expect(harness.start).not.toHaveBeenCalled();
  });

  it('auto-starts and exits the layout when the start commits no backend', async () => {
    const harness = createHarness();
    const preferred = vi.spyOn(fullscreenContext, 'preferredVideo').mockReturnValue(harness.video);
    const hasContext = vi.spyOn(fullscreenContext, 'hasContext').mockReturnValue(true);
    const hasSignal = vi.spyOn(fullscreenContext, 'hasPlayerSignal').mockReturnValue(true);
    try {
      await harness.enhancer.reconcileFullscreen(harness.nextToken());
    } finally {
      preferred.mockRestore();
      hasContext.mockRestore();
      hasSignal.mockRestore();
    }
    expect(harness.enterLayout).toHaveBeenCalled();
    expect(harness.exitLayout).toHaveBeenCalled();
    expect(harness.start).toHaveBeenCalledOnce();
    expect(harness.enhancer.automaticSession).toBe(false);
  });

  it('does not auto-start while a native retry is blocked', async () => {
    const harness = createHarness();
    harness.enhancer.nativeRetryBlocked = true;
    const preferred = vi.spyOn(fullscreenContext, 'preferredVideo').mockReturnValue(harness.video);
    const hasContext = vi.spyOn(fullscreenContext, 'hasContext').mockReturnValue(true);
    const hasSignal = vi.spyOn(fullscreenContext, 'hasPlayerSignal').mockReturnValue(true);
    try {
      await harness.enhancer.reconcileFullscreen(harness.nextToken());
    } finally {
      preferred.mockRestore();
      hasContext.mockRestore();
      hasSignal.mockRestore();
    }
    expect(harness.start).not.toHaveBeenCalled();
    expect(harness.stop).not.toHaveBeenCalled();
  });

  it('ignores stale tokens and disconnected videos', async () => {
    const harness = createHarness();
    await harness.enhancer.reconcileFullscreen(harness.nextToken() + 1);
    expect(harness.enterLayout).not.toHaveBeenCalled();

    const token = harness.nextToken();
    (harness.video as unknown as { isConnected: boolean }).isConnected = false;
    await harness.enhancer.reconcileFullscreen(token);
    expect(harness.enterLayout).not.toHaveBeenCalled();
    expect(harness.stop).not.toHaveBeenCalled();
  });
});
