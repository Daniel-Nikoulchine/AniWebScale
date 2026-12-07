import { describe, expect, it } from 'vitest';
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

  it('newestInFlightFrame reflects marked-started frames', () => {
    const scheduler = new RealEsrganFrameScheduler();
    const runner = new RealEsrganFrameJobRunner<string, string>(scheduler);
    expect(runner.newestInFlightFrame()).toBe(-1);

    expect(runner.submit(inFlightJob(5))).toBe(true);
    expect(runner.newestInFlightFrame()).toBe(5);

    expect(runner.submit(inFlightJob(9), 2)).toBe(true);
    expect(runner.newestInFlightFrame()).toBe(9);
    expect(scheduler.newestInFlightFrame()).toBe(9);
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
});
