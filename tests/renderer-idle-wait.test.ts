import { afterEach, describe, expect, it, vi } from 'vitest';
import { Renderer } from '../src/core/renderer';

function idleRenderer(): any {
  const renderer = Object.create(Renderer.prototype) as any;
  renderer.frameProcessing = false;
  renderer.rebuilding = false;
  return renderer;
}

describe('renderer idle waits', () => {
  afterEach(() => vi.useRealTimers());

  it('resolves immediately when no frame or rebuild holds resources', async () => {
    const renderer = idleRenderer();

    await expect(renderer.waitForFrameIdle()).resolves.toBeUndefined();
    await expect(renderer.waitForIdle()).resolves.toBeUndefined();
  });

  it('polls until the frame lock clears', async () => {
    const renderer = idleRenderer();
    renderer.frameProcessing = true;

    vi.useFakeTimers();
    let completed = false;
    const waiting = renderer.waitForFrameIdle().then(() => { completed = true; });
    await vi.advanceTimersByTimeAsync(20);
    expect(completed).toBe(false);
    renderer.frameProcessing = false;
    await vi.advanceTimersByTimeAsync(1);
    await waiting;
    expect(completed).toBe(true);
  });

  it('times out via fake timers while the predicate stays true', async () => {
    vi.useFakeTimers();
    const renderer = idleRenderer();
    renderer.rebuilding = true;

    let completed = false;
    const waiting = renderer.waitForCondition(() => renderer.rebuilding, 100)
      .then(() => { completed = true; });
    await vi.advanceTimersByTimeAsync(99);
    expect(completed).toBe(false);
    await vi.advanceTimersByTimeAsync(2);
    await waiting;
    expect(completed).toBe(true);
    expect(renderer.rebuilding).toBe(true);
  });

  it('applyConfiguration waits out a frame-path rebuild instead of building concurrently', async () => {
    vi.useFakeTimers();
    const renderer = idleRenderer();
    Object.assign(renderer, {
      destroyed: false,
      effects: [],
      targetDimensions: { width: 1, height: 1 },
      frameGenerationEnabled: false,
      pipelineEffectKey: 'stale',
      video: { videoWidth: 8, videoHeight: 8 },
      canvas: { width: 0, height: 0 },
      device: { queue: { onSubmittedWorkDone: async () => undefined } },
      flushGeneratedFrame: vi.fn(),
      createFrameGenerationResources: vi.fn(),
      generatedFrameAnimationId: null,
      attachPresentationTexture: vi.fn(),
      rebuilding: true,
    });
    renderer.buildPipelines = vi.fn(async () => undefined);
    renderer.processFrame = vi.fn(async () => true);
    renderer.stopFrameCallbacks = vi.fn();
    renderer.startFrameCallbacks = vi.fn();

    const updating = renderer.applyConfiguration({
      effects: [{ className: 'X' }],
      targetDimensions: { width: 2, height: 2 },
      frameGenerationEnabled: false,
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(renderer.buildPipelines).not.toHaveBeenCalled();
    renderer.rebuilding = false;
    await vi.advanceTimersByTimeAsync(1);
    await updating;
    expect(renderer.buildPipelines).toHaveBeenCalledOnce();
    expect(renderer.attachPresentationTexture).toHaveBeenCalledTimes(1);
    expect(renderer.effects).toEqual([{ className: 'X' }]);
    expect(renderer.canvas).toEqual({ width: 2, height: 2 });
  });
});
