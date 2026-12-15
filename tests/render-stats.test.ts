import { describe, expect, it } from 'vitest';
import { OverloadTracker } from '../src/core/render-stats';

describe('OverloadTracker', () => {
  it('does not warn before the window elapses', () => {
    const tracker = new OverloadTracker();
    expect(tracker.recordSample(true, 1000)).toBe(false);
    expect(tracker.recordSample(true, 2500)).toBe(false);
  });

  it('warns after the overload is sustained for 2000ms', () => {
    const tracker = new OverloadTracker();
    tracker.recordSample(true, 1000);
    expect(tracker.recordSample(true, 3000)).toBe(true);
  });

  it('clears the window when a sample is not overloaded', () => {
    const tracker = new OverloadTracker();
    tracker.recordSample(true, 1000);
    tracker.recordSample(true, 2500);
    expect(tracker.recordSample(false, 2600)).toBe(false);
    expect(tracker.recordSample(true, 2700)).toBe(false);
    expect(tracker.recordSample(true, 5000)).toBe(true);
  });

  it('reset clears the window', () => {
    const tracker = new OverloadTracker();
    tracker.recordSample(true, 1000);
    tracker.recordSample(true, 3000);
    tracker.reset();
    expect(tracker.recordSample(true, 3100)).toBe(false);
  });

  it('only warns while samples keep coming', () => {
    const tracker = new OverloadTracker();
    tracker.recordSample(true, 1000);
    tracker.recordSample(true, 3000);
    expect(tracker.recordSample(true, 4000)).toBe(true);
    expect(tracker.recordSample(true, 5000)).toBe(true);
  });
});


