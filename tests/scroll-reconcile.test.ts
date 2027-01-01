// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { associateEnhancer, destroyAllManagedEnhancers } from '../src/core/video-manager';
import { VideoEnhancer } from '../src/core/video-enhancer';
import { makeVideo, resetDocument } from './dom-fixtures';

describe('scroll reconciliation', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('ResizeObserver', class { observe = vi.fn(); disconnect = vi.fn(); });
    vi.stubGlobal('chrome', {
      runtime: { sendMessage: vi.fn(async () => ({ ok: true })) },
      storage: { local: { get: vi.fn(async () => ({})) } },
    });
  });

  afterEach(() => {
    destroyAllManagedEnhancers();
    resetDocument();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function measurementsPerScroll(videoCount: number): Promise<number> {
    const measured = vi.fn();
    for (let index = 0; index < videoCount; index += 1) {
      const video = makeVideo({ width: 480, height: 270 });
      const measure = video.getBoundingClientRect.bind(video);
      video.getBoundingClientRect = () => {
        measured();
        return measure();
      };
      document.body.append(video);
      associateEnhancer(video, VideoEnhancer.create(video));
    }
    await vi.advanceTimersByTimeAsync(200);
    measured.mockClear();
    window.dispatchEvent(new Event('scroll'));
    await vi.advanceTimersByTimeAsync(200);
    destroyAllManagedEnhancers();
    return measured.mock.calls.length;
  }

  it('measures a constant number of layouts per inline video', async () => {
    const single = await measurementsPerScroll(1);
    expect(single).toBeGreaterThan(0);
    expect(await measurementsPerScroll(8)).toBe(single * 8);
  });
});
