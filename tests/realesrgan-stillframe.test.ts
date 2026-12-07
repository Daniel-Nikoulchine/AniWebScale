import { describe, expect, it } from 'vitest';
import {
  hashFrameBytes,
  STILLFRAME_HOLD_AFTER,
  StillframeTracker,
} from '../src/shared/realesrgan-stillframe';

describe('hashFrameBytes', () => {
  it('is deterministic and distinguishes content', () => {
    const a = new Uint8Array(4096).fill(7);
    const b = new Uint8Array(4096).fill(7);
    b[1024] = 8;
    expect(hashFrameBytes(a.slice())).toBe(hashFrameBytes(a));
    expect(hashFrameBytes(a)).not.toBe(hashFrameBytes(b));
  });

  it('is length-sensitive', () => {
    expect(hashFrameBytes(new Uint8Array(1024).fill(1))).not.toBe(
      hashFrameBytes(new Uint8Array(2048).fill(1)),
    );
  });

  it.each([0, 16, 32, 2000, 4080])('detects a sampled-byte change at offset %i', offset => {
    const base = new Uint8Array(4096).fill(128);
    const changed = new Uint8Array(base);
    changed[offset] = 129;
    expect(hashFrameBytes(changed)).not.toBe(hashFrameBytes(base));
  });
});

describe('StillframeTracker', () => {
  it(`holds from the ${STILLFRAME_HOLD_AFTER}rd consecutive identical frame`, () => {
    const tracker = new StillframeTracker();
    expect(tracker.observe(11, 'g')).toBe(1);
    expect(tracker.observe(11, 'g')).toBe(2);
    expect(tracker.observe(11, 'g')).toBe(3);
    expect(tracker.observe(11, 'g')).toBe(4);
  });

  it('resets the run on any content change (scrub-safe)', () => {
    const tracker = new StillframeTracker();
    tracker.observe(11, 'g');
    tracker.observe(11, 'g');
    tracker.observe(11, 'g');
    expect(tracker.observe(22, 'g')).toBe(1);
    expect(tracker.observe(22, 'g')).toBe(2);
  });

  it('resets the run on geometry change even for identical bytes', () => {
    const tracker = new StillframeTracker();
    tracker.observe(11, 'g1');
    tracker.observe(11, 'g1');
    expect(tracker.observe(11, 'g2')).toBe(1);
  });

  it('a single transient duplicate never holds', () => {
    const tracker = new StillframeTracker();
    expect(tracker.observe(11, 'g')).toBe(1);
    expect(tracker.observe(11, 'g')).toBe(2);
    expect(tracker.observe(12, 'g')).toBe(1);
    expect(tracker.observe(12, 'g')).toBe(2);
    expect(tracker.observe(12, 'g') >= STILLFRAME_HOLD_AFTER).toBe(true);
  });

  it('reset() clears the run', () => {
    const tracker = new StillframeTracker();
    tracker.observe(11, 'g');
    tracker.observe(11, 'g');
    tracker.reset();
    expect(tracker.observe(11, 'g')).toBe(1);
  });
});
