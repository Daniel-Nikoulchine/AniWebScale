import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VideoEnhancer } from '../src/core/video-enhancer';
import { EnhancerTransition } from '../src/core/enhancer-transition';
import type { Anime4KWebExtSettings, RenderStats } from '../src/types';
import { DEFAULT_SETTINGS } from '../src/utils/settings';

const OVERLOAD_STATS: RenderStats = {
  fps: 24,
  renderMs: 60,
  droppedFrames: 0,
  warning: true,
  realesrgan: {
    readbackMs: 5, inferMs: 50, composeMs: 2, runnerPct: 100, gpuComposePct: 0, nativePct: 0,
    count: 12, enhancedFps: 10,
  },
  frameBudgetMs: 1000 / 24,
};

function realesrganSettings(capHeight: 480 | 432 | 405 = 480) {
  return { ...DEFAULT_SETTINGS, mode: 'REALESRGAN' as const, realesrganCapHeight: capHeight };
}

function createHarness(overrides: { renderer?: unknown; destroyed?: boolean; video?: unknown } = {}) {
  const canvas = { width: 0, height: 0 };
  const updateConfiguration = vi.fn(async (_config: { effects?: Array<{ params?: Record<string, unknown> }> }) => undefined);
  const renderer = { updateConfiguration, destroy: vi.fn() };
  const setOverlayStats = vi.fn();
  const enhancer = Object.create(VideoEnhancer.prototype) as any;
  enhancer.destroyed = overrides.destroyed ?? false;
  enhancer.currentSettings = { ...realesrganSettings(), statsEnabled: true };
  enhancer.renderer = 'renderer' in overrides ? overrides.renderer : renderer;
  enhancer.transitions = new EnhancerTransition();
  enhancer.transitions.markWebGPUActive();
  enhancer.video = overrides.video ?? {
    getBoundingClientRect: () => ({ width: 640, height: 360 }),
    videoWidth: 640,
    videoHeight: 360,
  };
  enhancer.overlay = {
    getCanvas: () => canvas,
    sizeCanvas: (width: number, height: number) => {
      if (canvas.width === width && canvas.height === height) return false;
      canvas.width = width;
      canvas.height = height;
      return true;
    },
    canvasSize: () => ({ width: canvas.width, height: canvas.height }),
    setStats: setOverlayStats,
  };
  enhancer.autoCap = null;
  enhancer.lastStats = null;
  enhancer.targetUpdateTimer = undefined;
  enhancer.handleRendererError = vi.fn(async () => undefined);
  return {
    enhancer,
    updateConfiguration,
    setOverlayStats,
    setSettings: (next: Anime4KWebExtSettings) => { enhancer.currentSettings = next; },
    setWebgpu: (next: boolean) => {
      if (next) enhancer.transitions.markWebGPUActive();
      else enhancer.transitions.markIdle();
    },
    setDestroyed: (next: boolean) => { enhancer.destroyed = next; },
  };
}

describe('VideoEnhancer stats and auto-cap', () => {
  beforeEach(() => {
    vi.stubGlobal('window', {
      devicePixelRatio: 1,
      screen: { width: 1920, height: 1080 },
      setTimeout: vi.fn(() => 7),
      clearTimeout: vi.fn(),
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('fans stats to the overlay only while stats are enabled', () => {
    const { enhancer, setOverlayStats, setSettings } = createHarness();
    enhancer.handleStats(OVERLOAD_STATS);
    expect(setOverlayStats).toHaveBeenLastCalledWith(OVERLOAD_STATS);

    setSettings({ ...DEFAULT_SETTINGS, statsEnabled: false });
    enhancer.handleStats(OVERLOAD_STATS);
    expect(setOverlayStats).toHaveBeenLastCalledWith(null);
  });

  it('steps the RealESRGAN auto-cap on sustained overload and rebuilds effects', async () => {
    const { enhancer, updateConfiguration } = createHarness();
    enhancer.handleStats(OVERLOAD_STATS);

    await vi.waitFor(() => expect(updateConfiguration).toHaveBeenCalledOnce());
    const effects = updateConfiguration.mock.calls[0]![0].effects!;
    expect(effects[0]!.params).toMatchObject({ maxInferenceHeight: 432 });
    expect(enhancer.effectiveAutoCap).toBe(432);
  });

  it('does not step when RealESRGAN is not webgpu-active', async () => {
    const { enhancer, updateConfiguration, setWebgpu } = createHarness();
    setWebgpu(false);
    enhancer.handleStats(OVERLOAD_STATS);
    await Promise.resolve();

    expect(updateConfiguration).not.toHaveBeenCalled();
    expect(enhancer.effectiveAutoCap).toBeNull();
  });

  it('retargets the override to the stored cap on a settings change', async () => {
    const { enhancer } = createHarness();
    enhancer.handleStats(OVERLOAD_STATS);
    await vi.waitFor(() => expect(enhancer.effectiveAutoCap).toBe(432));

    enhancer.applyStatsSettings(realesrganSettings(405));
    expect(enhancer.effectiveAutoCap).toBe(405);
  });

  it('preserves the effective cap when only statistics visibility changes', async () => {
    const { enhancer, setSettings, updateConfiguration, setOverlayStats } = createHarness();
    enhancer.handleStats(OVERLOAD_STATS);
    await vi.waitFor(() => expect(enhancer.effectiveAutoCap).toBe(432));
    const previous = { ...realesrganSettings(), statsEnabled: true };
    const next = { ...previous, statsEnabled: false };
    setSettings(next);
    enhancer.applyStatsSettings(next, previous);

    expect(enhancer.effectiveAutoCap).toBe(432);
    expect(updateConfiguration).toHaveBeenCalledOnce();
    expect(setOverlayStats).toHaveBeenLastCalledWith(null);
    setSettings(previous);
    enhancer.applyStatsSettings(previous, next);
    expect(setOverlayStats).toHaveBeenLastCalledWith(OVERLOAD_STATS);
  });

  it('keeps the effective cap when the player target changes', async () => {
    let width = 640;
    const { enhancer, updateConfiguration } = createHarness({
      video: {
        videoWidth: 640, videoHeight: 360,
        getBoundingClientRect: () => ({ width, height: width * 9 / 16 }),
      },
    });
    enhancer.handleStats(OVERLOAD_STATS);
    await vi.waitFor(() => expect(enhancer.effectiveAutoCap).toBe(432));
    width = 1280;
    enhancer.scheduleAutoTargetUpdate();
    const refresh = vi.mocked(window.setTimeout).mock.calls[0]![0];
    if (typeof refresh !== 'function') throw new Error('Expected a target refresh callback');
    refresh();
    await Promise.resolve();
    await Promise.resolve();

    expect(updateConfiguration).toHaveBeenLastCalledWith(expect.objectContaining({
      effects: [expect.objectContaining({ params: expect.objectContaining({ maxInferenceHeight: 432 }) })],
    }));
  });

  it('drops the ephemeral cap when the mode leaves RealESRGAN or resources release', async () => {
    const { enhancer, setSettings } = createHarness();
    enhancer.handleStats(OVERLOAD_STATS);
    await vi.waitFor(() => expect(enhancer.effectiveAutoCap).toBe(432));

    const plain: Anime4KWebExtSettings = { ...DEFAULT_SETTINGS, mode: 'A' };
    setSettings(plain);
    enhancer.applyStatsSettings(plain);
    expect(enhancer.effectiveAutoCap).toBeNull();

    enhancer.handleStats(OVERLOAD_STATS);
    const realesrgan = realesrganSettings();
    setSettings(realesrgan);
    enhancer.applyStatsSettings(realesrgan);
    enhancer.handleStats(OVERLOAD_STATS);
    await vi.waitFor(() => expect(enhancer.effectiveAutoCap).toBe(432));
    enhancer.releaseWebGPUResources();
    expect(enhancer.effectiveAutoCap).toBeNull();
  });

  it('queues a delayed auto-target refresh and clearAutoTargetUpdate cancels it', () => {
    const { enhancer } = createHarness();
    enhancer.scheduleAutoTargetUpdate();
    expect(window.setTimeout).toHaveBeenCalledOnce();
    enhancer.clearAutoTargetUpdate();
    expect(window.clearTimeout).toHaveBeenCalledWith(7);
  });

  it('does not queue an auto-target refresh without a live renderer or after destroy', () => {
    createHarness({ renderer: null }).enhancer.scheduleAutoTargetUpdate();
    createHarness({ destroyed: true }).enhancer.scheduleAutoTargetUpdate();
    expect(window.setTimeout).not.toHaveBeenCalled();
  });
});
