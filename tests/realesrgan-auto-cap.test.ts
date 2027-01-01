import { describe, expect, it } from 'vitest';
import {
  AUTO_CAP_DOWN_COOLDOWN_MS,
  AUTO_CAP_UP_WINDOW_MS,
  RealEsrganAutoCap,
  nextCapDown,
  nextCapUp,
} from '../src/shared/realesrgan-auto-cap';

describe('realesrgan auto-cap ladder', () => {
  it('steps 2160 -> 1440 -> 1080 -> 720 -> 480 -> 432 -> 405 -> 360 and back', () => {
    expect(nextCapDown(2160)).toBe(1440);
    expect(nextCapDown(1440)).toBe(1080);
    expect(nextCapDown(1080)).toBe(720);
    expect(nextCapDown(720)).toBe(480);
    expect(nextCapDown(480)).toBe(432);
    expect(nextCapDown(432)).toBe(405);
    expect(nextCapDown(405)).toBe(360);
    expect(nextCapDown(360)).toBeNull();
    expect(nextCapUp(360)).toBe(405);
    expect(nextCapUp(405)).toBe(432);
    expect(nextCapUp(432)).toBe(480);
    expect(nextCapUp(480)).toBe(720);
    expect(nextCapUp(720)).toBe(1080);
    expect(nextCapUp(1080)).toBe(1440);
    expect(nextCapUp(1440)).toBe(2160);
    expect(nextCapUp(2160)).toBeNull();
  });
});

describe('RealEsrganAutoCap', () => {
  it('starts at the user cap with no override', () => {
    const cap = new RealEsrganAutoCap(480);
    expect(cap.effectiveCap).toBe(480);
  });

  it('steps down from the 720 user cap to 480 on overload', () => {
    const cap = new RealEsrganAutoCap(720);
    expect(cap.onStats({ warning: true, inferMs: 80, frameBudgetMs: 41.7, now: 10_000 })).toBe(480);
    expect(cap.effectiveCap).toBe(480);
  });

  it('steps down from the 2160 user cap to 1440 on overload', () => {
    const cap = new RealEsrganAutoCap(2160);
    expect(cap.onStats({ warning: true, inferMs: 300, frameBudgetMs: 41.7, now: 10_000 })).toBe(1440);
    expect(cap.effectiveCap).toBe(1440);
  });

  it('steps down on overload and respects the cooldown', () => {
    const cap = new RealEsrganAutoCap(480);
    expect(cap.onStats({ warning: true, inferMs: 50, frameBudgetMs: 41.7, now: 10_000 })).toBe(432);
    expect(cap.effectiveCap).toBe(432);
    expect(cap.onStats({ warning: true, inferMs: 50, frameBudgetMs: 41.7, now: 12_000 })).toBeNull();
    expect(cap.effectiveCap).toBe(432);
    expect(cap.onStats({ warning: true, inferMs: 50, frameBudgetMs: 41.7, now: 10_000 + AUTO_CAP_DOWN_COOLDOWN_MS + 1 })).toBe(405);
    expect(cap.onStats({ warning: true, inferMs: 50, frameBudgetMs: 41.7, now: 10_000 + 2 * AUTO_CAP_DOWN_COOLDOWN_MS + 2 })).toBe(360);
    expect(cap.onStats({ warning: true, inferMs: 50, frameBudgetMs: 41.7, now: 30_000 })).toBeNull();
    expect(cap.effectiveCap).toBe(360);
  });

  it('starts overload recovery from the hardware limit and never steps above it', () => {
    const cap = new RealEsrganAutoCap(2160);
    const fast = { warning: false, inferMs: 8, frameBudgetMs: 41.7, now: 10_000 };
    expect(cap.onStats({ ...fast, warning: true }, 720)).toBe(480);
    expect(cap.onStats(fast, 720)).toBeNull();
    expect(cap.onStats({ ...fast, now: 30_000 }, 720)).toBe(720);
    expect(cap.onStats({ ...fast, now: 40_000 }, 720)).toBeNull();
    expect(cap.onStats({ ...fast, now: 60_000 }, 720)).toBeNull();
    expect(cap.onStats({ ...fast, now: 70_000 }, null)).toBeNull();
    expect(cap.onStats({ ...fast, now: 90_000 }, null)).toBe(1080);
  });

  it('never steps above the user cap', () => {
    const cap = new RealEsrganAutoCap(432);
    expect(cap.onStats({ warning: true, inferMs: 50, frameBudgetMs: 41.7, now: 10_000 })).toBe(405);
    expect(cap.onStats({ warning: false, inferMs: 10, frameBudgetMs: 41.7, now: 40_000 })).toBeNull();
    expect(cap.effectiveCap).toBe(405);
  });

  it('steps back up after sustained headroom, never past the user cap', () => {
    const cap = new RealEsrganAutoCap(480);
    expect(cap.onStats({ warning: true, inferMs: 50, frameBudgetMs: 41.7, now: 10_000 })).toBe(432);
    expect(cap.onStats({ warning: false, inferMs: 10, frameBudgetMs: 41.7, now: 12_000 })).toBeNull();
    expect(cap.onStats({ warning: true, inferMs: 50, frameBudgetMs: 41.7, now: 20_000 })).toBe(405);
    const t0 = 40_000;
    expect(cap.onStats({ warning: false, inferMs: 10, frameBudgetMs: 41.7, now: t0 })).toBeNull();
    expect(cap.onStats({ warning: false, inferMs: 10, frameBudgetMs: 41.7, now: t0 + AUTO_CAP_UP_WINDOW_MS + 1 })).toBe(432);
    expect(cap.effectiveCap).toBe(432);
    const t1 = t0 + AUTO_CAP_UP_WINDOW_MS + 10_000;
    expect(cap.onStats({ warning: false, inferMs: 10, frameBudgetMs: 41.7, now: t1 })).toBeNull();
    expect(cap.onStats({ warning: false, inferMs: 10, frameBudgetMs: 41.7, now: t1 + AUTO_CAP_UP_WINDOW_MS + 1 })).toBe(480);
    expect(cap.effectiveCap).toBe(480);
  });

  it('does not step up without infer timings or budget', () => {
    const cap = new RealEsrganAutoCap(480);
    expect(cap.onStats({ warning: true, inferMs: 50, frameBudgetMs: 41.7, now: 10_000 })).toBe(432);
    expect(cap.onStats({ warning: false, inferMs: null, frameBudgetMs: 41.7, now: 40_000 })).toBeNull();
    expect(cap.onStats({ warning: false, inferMs: 10, frameBudgetMs: null, now: 60_000 })).toBeNull();
    expect(cap.effectiveCap).toBe(432);
  });

  it('does not step up while pacing is still behind presentation', () => {
    const cap = new RealEsrganAutoCap(480);
    expect(cap.onStats({ warning: true, inferMs: 50, frameBudgetMs: 41.7, now: 10_000 })).toBe(432);
    expect(cap.onStats({
      warning: false, inferMs: 10, frameBudgetMs: 41.7, now: 40_000,
      enhancedFps: 12, presentationFps: 24,
    })).toBeNull();
    expect(cap.onStats({
      warning: false, inferMs: 10, frameBudgetMs: 41.7, now: 60_000,
      enhancedFps: 22, presentationFps: 24,
    })).toBeNull();
    expect(cap.onStats({
      warning: false, inferMs: 10, frameBudgetMs: 41.7, now: 60_000 + AUTO_CAP_UP_WINDOW_MS + 1,
      enhancedFps: 23, presentationFps: 24,
    })).toBe(480);
  });

  it('reset clears the override and retargets the ceiling', () => {
    const cap = new RealEsrganAutoCap(480);
    expect(cap.onStats({ warning: true, inferMs: 50, frameBudgetMs: 41.7, now: 10_000 })).toBe(432);
    cap.reset(405, 50_000);
    expect(cap.effectiveCap).toBe(405);
    expect(cap.onStats({ warning: true, inferMs: 50, frameBudgetMs: 41.7, now: 51_000 })).toBeNull();
  });
});
