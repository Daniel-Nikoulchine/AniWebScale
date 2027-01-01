import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EnhancerStatsConsumer } from '../src/core/enhancer-stats-consumer';
import { EnhancerTransition } from '../src/core/enhancer-transition';
import type { Renderer, RendererOptions } from '../src/core/renderer';
import type { Anime4KWebExtSettings, RenderStats } from '../src/types';
import { DEFAULT_SETTINGS } from '../src/utils/settings';
import { deferred, FakeRenderer, FakeVideo } from './enhancer-harness';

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

function createHarness(overrides: { active?: boolean; destroyed?: boolean; video?: FakeVideo } = {}) {
  const canvas = { width: 0, height: 0 };
  const video = overrides.video ?? new FakeVideo();
  const renderer = new FakeRenderer({} as RendererOptions);
  const transitions = new EnhancerTransition();
  if (overrides.active !== false) {
    transitions.activate({ kind: 'webgpu', renderer: renderer as unknown as Renderer });
  }
  let settings: Anime4KWebExtSettings = { ...realesrganSettings(), statsEnabled: true };
  const setOverlayStats = vi.fn();
  const onRendererError = vi.fn(async () => undefined);
  const consumer = new EnhancerStatsConsumer({
    transitions,
    settings: () => settings,
    video: () => video.element,
    isDestroyed: () => overrides.destroyed ?? false,
    setOverlayStats,
    sizeCanvas: (width, height) => {
      if (canvas.width === width && canvas.height === height) return false;
      Object.assign(canvas, { width, height });
      return true;
    },
    onRendererError,
  });
  return {
    consumer,
    transitions,
    updateConfiguration: renderer.updateConfiguration,
    setOverlayStats,
    onRendererError,
    setSettings: (next: Anime4KWebExtSettings) => { settings = next; },
  };
}

describe('EnhancerStatsConsumer stats and auto-cap', () => {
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
    const { consumer, setOverlayStats, setSettings } = createHarness();
    consumer.handleStats(OVERLOAD_STATS);
    expect(setOverlayStats).toHaveBeenLastCalledWith(OVERLOAD_STATS);

    setSettings({ ...DEFAULT_SETTINGS, statsEnabled: false });
    consumer.handleStats(OVERLOAD_STATS);
    expect(setOverlayStats).toHaveBeenLastCalledWith(null);
  });

  it('steps the RealESRGAN auto-cap on sustained overload and rebuilds effects', async () => {
    const { consumer, updateConfiguration } = createHarness();
    consumer.handleStats(OVERLOAD_STATS);

    await vi.waitFor(() => expect(updateConfiguration).toHaveBeenCalledOnce());
    const effects = updateConfiguration.mock.calls[0]![0].effects!;
    expect(effects[0]!.params).toMatchObject({ maxInferenceHeight: 432 });
    expect(consumer.effectiveAutoCap).toBe(432);
  });

  it('reports the live renderer ceiling and steps down without lowering the stored preference', async () => {
    const { consumer, transitions, setSettings, updateConfiguration } = createHarness();
    const settings = { ...realesrganSettings(), realesrganCapHeight: 1080 as const };
    setSettings(settings);
    Object.assign(transitions.renderer!, { realesrganCapLimit: 720 });
    expect(consumer.effectiveAutoCap).toBe(720);
    consumer.handleStats(OVERLOAD_STATS);
    await vi.waitFor(() => expect(updateConfiguration).toHaveBeenCalledOnce());
    expect(updateConfiguration.mock.calls[0]![0].effects[0]!.params).toMatchObject({ maxInferenceHeight: 480 });
    expect(consumer.effectiveAutoCap).toBe(480);
    expect(settings.realesrganCapHeight).toBe(1080);
  });

  it('does not step when RealESRGAN is not webgpu-active', async () => {
    const { consumer, updateConfiguration } = createHarness({ active: false });
    consumer.handleStats(OVERLOAD_STATS);
    await Promise.resolve();

    expect(updateConfiguration).not.toHaveBeenCalled();
    expect(consumer.effectiveAutoCap).toBeNull();
  });

  it('retargets the override to the stored cap on a settings change', async () => {
    const { consumer } = createHarness();
    consumer.handleStats(OVERLOAD_STATS);
    await vi.waitFor(() => expect(consumer.effectiveAutoCap).toBe(432));

    consumer.applyStatsSettings(realesrganSettings(405));
    expect(consumer.effectiveAutoCap).toBe(405);
  });

  it('preserves the effective cap when only statistics visibility changes', async () => {
    const { consumer, setSettings, updateConfiguration, setOverlayStats } = createHarness();
    consumer.handleStats(OVERLOAD_STATS);
    await vi.waitFor(() => expect(consumer.effectiveAutoCap).toBe(432));
    const previous = { ...realesrganSettings(), statsEnabled: true };
    const next = { ...previous, statsEnabled: false };
    setSettings(next);
    consumer.applyStatsSettings(next, previous);

    expect(consumer.effectiveAutoCap).toBe(432);
    expect(updateConfiguration).toHaveBeenCalledOnce();
    expect(setOverlayStats).toHaveBeenLastCalledWith(null);
    setSettings(previous);
    consumer.applyStatsSettings(previous, next);
    expect(setOverlayStats).toHaveBeenLastCalledWith(OVERLOAD_STATS);
  });

  it('keeps the effective cap when the player target changes', async () => {
    const video = new FakeVideo();
    const { consumer, updateConfiguration } = createHarness({ video });
    consumer.handleStats(OVERLOAD_STATS);
    await vi.waitFor(() => expect(consumer.effectiveAutoCap).toBe(432));
    video.width = 1280;
    consumer.scheduleAutoTargetUpdate();
    const refresh = vi.mocked(window.setTimeout).mock.calls[0]![0];
    if (typeof refresh !== 'function') throw new Error('Expected a target refresh callback');
    refresh();
    await vi.waitFor(() => expect(updateConfiguration).toHaveBeenCalledTimes(2));

    expect(updateConfiguration).toHaveBeenLastCalledWith(expect.objectContaining({
      effects: [expect.objectContaining({ params: expect.objectContaining({ maxInferenceHeight: 432 }) })],
    }));
  });

  it('drops the ephemeral cap when the mode leaves RealESRGAN or resources release', async () => {
    const { consumer, setSettings } = createHarness();
    consumer.handleStats(OVERLOAD_STATS);
    await vi.waitFor(() => expect(consumer.effectiveAutoCap).toBe(432));

    const plain: Anime4KWebExtSettings = { ...DEFAULT_SETTINGS, mode: 'A' };
    setSettings(plain);
    consumer.applyStatsSettings(plain);
    expect(consumer.effectiveAutoCap).toBeNull();

    consumer.handleStats(OVERLOAD_STATS);
    const realesrgan = realesrganSettings();
    setSettings(realesrgan);
    consumer.applyStatsSettings(realesrgan);
    consumer.handleStats(OVERLOAD_STATS);
    await vi.waitFor(() => expect(consumer.effectiveAutoCap).toBe(432));
    consumer.release();
    expect(consumer.effectiveAutoCap).toBeNull();
  });

  it('queues a delayed auto-target refresh and clearAutoTargetUpdate cancels it', () => {
    const { consumer } = createHarness();
    consumer.scheduleAutoTargetUpdate();
    expect(window.setTimeout).toHaveBeenCalledOnce();
    consumer.clearAutoTargetUpdate();
    expect(window.clearTimeout).toHaveBeenCalledWith(7);
  });

  it('does not queue an auto-target refresh without a live renderer or after destroy', () => {
    createHarness({ active: false }).consumer.scheduleAutoTargetUpdate();
    createHarness({ destroyed: true }).consumer.scheduleAutoTargetUpdate();
    expect(window.setTimeout).not.toHaveBeenCalled();
  });

  it('waits for a running transition before refreshing the auto target', async () => {
    const { consumer, transitions, updateConfiguration } = createHarness();
    const running = deferred<void>();
    void transitions.enqueue(() => running.promise);
    consumer.scheduleAutoTargetUpdate();
    (vi.mocked(window.setTimeout).mock.calls[0]![0] as unknown as () => void)();
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(updateConfiguration).not.toHaveBeenCalled();

    running.resolve();
    await vi.waitFor(() => expect(updateConfiguration).toHaveBeenCalledOnce());
  });

  it('reports a failed auto-cap step to the renderer fallback', async () => {
    const { consumer, updateConfiguration, onRendererError } = createHarness();
    const failure = new Error('device lost');
    updateConfiguration.mockRejectedValueOnce(failure);
    consumer.handleStats(OVERLOAD_STATS);
    await vi.waitFor(() => expect(onRendererError).toHaveBeenCalledExactlyOnceWith(failure));
  });
});
