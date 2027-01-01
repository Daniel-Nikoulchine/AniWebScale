import { afterEach, describe, expect, it, vi } from 'vitest';
import { queryTabVideos } from '../src/ui/tab-videos';

const snapshot = { presentation: 'webgpu', inference: 'anime4k', mode: 'B', quality: 'M', source: { width: 640, height: 360 }, output: { width: 1920, height: 1080 }, effectiveCap: null, fps: 24, lastError: null };
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
describe('live frame diagnostics', () => {
  it('collects snapshots from cross-origin frames and ignores inaccessible or malformed replies', async () => {
    vi.stubGlobal('chrome', {
      webNavigation: { getAllFrames: async () => [{ frameId: 0 }, { frameId: 3 }, { frameId: 4 }] },
      tabs: { sendMessage: async (_tab: number, _message: unknown, options: { frameId: number }) => {
        if (options.frameId === 0) throw new Error('No receiver');
        return options.frameId === 3 ? { videos: [snapshot] } : { videos: [{ ...snapshot, fps: 'bad' }] };
      } },
    });
    expect(await queryTabVideos(7)).toEqual({ reachable: true, mainFrameReachable: false, videos: [snapshot] });
  });

  it('finishes when a frame stops answering', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('chrome', { webNavigation: { getAllFrames: async () => [{ frameId: 0 }] }, tabs: { sendMessage: () => new Promise(() => {}) } });
    const pending = queryTabVideos(7);
    await vi.advanceTimersByTimeAsync(1600);
    expect(await pending).toEqual({ reachable: false, mainFrameReachable: false, videos: [] });
  });
});
