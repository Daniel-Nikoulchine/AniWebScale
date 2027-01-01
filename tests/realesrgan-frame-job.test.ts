import { describe, expect, it, vi } from 'vitest';
import { RealEsrganFrameScheduler } from '../src/shared/realesrgan-pacing';
import { RealEsrganFrameJobRunner } from '../src/core/realesrgan-frame-job';

function inFlightJob(frame: number) {
  return {
    frame,
    capture: async () => `c${frame}`,
    infer: () => new Promise<string>(() => { void 0; }),
  };
}

describe('RealEsrganFrameJobRunner pacing delegation', () => {
  it('noteSkipped proxies to the scheduler skip count', () => {
    const scheduler = new RealEsrganFrameScheduler();
    const runner = new RealEsrganFrameJobRunner<string, string>(scheduler);
    expect(runner.submit(inFlightJob(1))).toBe(true);

    runner.noteSkipped(2);
    expect(scheduler.skippedFrames).toBe(1);
    expect(runner.skippedFrames).toBe(1);

    runner.noteSkipped(3);
    expect(scheduler.skippedFrames).toBe(2);
    expect(runner.skippedFrames).toBe(2);
  });

  it('newest in-flight frame reflects marked-started frames', () => {
    const scheduler = new RealEsrganFrameScheduler();
    const runner = new RealEsrganFrameJobRunner<string, string>(scheduler);
    expect(scheduler.newestInFlightFrame()).toBe(-1);

    expect(runner.submit(inFlightJob(5))).toBe(true);
    expect(scheduler.newestInFlightFrame()).toBe(5);

    expect(runner.submit(inFlightJob(9), 2)).toBe(true);
    expect(scheduler.newestInFlightFrame()).toBe(9);
  });

  it('drops late readbacks before inference and accepts a fresh sequence after reset', () => {
    const runner = new RealEsrganFrameJobRunner(new RealEsrganFrameScheduler());
    expect(runner.beginInference(7)).toBe(true);
    expect(runner.beginInference(6)).toBe(false);
    expect(runner.beginInference(8)).toBe(true);
    expect(runner.staleSkippedFrames).toBe(1);
    runner.reset();
    expect(runner.beginInference(1)).toBe(true);
  });

  it('shouldStaleSkip is true only beyond the threshold', () => {
    const scheduler = new RealEsrganFrameScheduler();
    const runner = new RealEsrganFrameJobRunner<string, string>(scheduler);
    expect(runner.submit(inFlightJob(10))).toBe(true);

    expect(runner.shouldStaleSkip(5, 5)).toBe(false);
    expect(runner.shouldStaleSkip(4, 5)).toBe(true);
    expect(runner.shouldStaleSkip(9, 5)).toBe(false);
  });

  it('skippedFrames exposes the scheduler value without local counting', () => {
    const scheduler = new RealEsrganFrameScheduler();
    const runner = new RealEsrganFrameJobRunner<string, string>(scheduler);
    expect(runner.skippedFrames).toBe(0);

    runner.noteSkipped(4);
    expect(runner.skippedFrames).toBe(0);
    expect(scheduler.skippedFrames).toBe(0);
  });

  it('counts presented drops and stale skips locally and resets them', () => {
    const runner = new RealEsrganFrameJobRunner<string, string>(new RealEsrganFrameScheduler());
    runner.notePresentedDropped();
    runner.notePresentedDropped();
    runner.noteStaleSkipped();
    expect(runner.presentedDropped).toBe(2);
    expect(runner.staleSkippedFrames).toBe(1);

    runner.reset();
    expect(runner.presentedDropped).toBe(0);
    expect(runner.staleSkippedFrames).toBe(0);
  });

  it('submitStagingFrame releases the claim exactly once after the drain settles', async () => {
    const runner = new RealEsrganFrameJobRunner<string, void>(new RealEsrganFrameScheduler());
    const released: string[] = [];
    const drain = vi.fn(async () => undefined);

    expect(runner.submitStagingFrame(1, 'claim-1', claim => released.push(claim), 1, drain)).toBe(true);
    await vi.waitFor(() => expect(released).toEqual(['claim-1']));
    expect(drain).toHaveBeenCalledWith('claim-1', 1);
  });

  it('submitStagingFrame releases the claim when admission rejects the frame', async () => {
    const runner = new RealEsrganFrameJobRunner<string, void>(new RealEsrganFrameScheduler());
    const released: string[] = [];
    const drain = vi.fn(async () => undefined);
    expect(runner.submitStagingFrame(10, 'in-flight', claim => released.push(claim), 1, () => new Promise<void>(() => { void 0; }))).toBe(true);

    expect(runner.submitStagingFrame(11, 'claim-11', claim => released.push(claim), 1, drain)).toBe(false);
    expect(released).toEqual(['claim-11']);
    expect(drain).not.toHaveBeenCalled();
  });

  it('submitStagingFrame still releases the claim when the drain throws', async () => {
    const runner = new RealEsrganFrameJobRunner<string, void>(new RealEsrganFrameScheduler());
    const released: string[] = [];

    expect(runner.submitStagingFrame(1, 'claim-1', claim => released.push(claim), 1, async () => {
      throw new Error('drain failed');
    })).toBe(true);
    await vi.waitFor(() => expect(released).toEqual(['claim-1']));
  });
});
