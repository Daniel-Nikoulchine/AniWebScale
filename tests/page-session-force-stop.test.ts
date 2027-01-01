import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initializePageSession } from '../src/core/page-session';
import { NativeIsolationSession } from '../src/core/native-isolation';
import * as videoManager from '../src/core/video-manager';
import type { VideoEnhancer } from '../src/core/video-enhancer';
import { deferred, FakeVideo } from './enhancer-harness';

type MessageListener = (
  request: unknown,
  sender: { id?: string },
  sendResponse: (response: unknown) => void,
) => unknown;

describe('page session force stop', () => {
  let listener: MessageListener;

  beforeEach(() => {
    vi.stubGlobal('chrome', {
      runtime: {
        getManifest: () => ({ version: '1.0.0' }),
        id: 'extension',
        onMessage: { addListener: (added: MessageListener) => { listener = added; } },
        sendMessage: vi.fn(async () => ({ ok: true })),
      },
      storage: {
        onChanged: { addListener: vi.fn() },
        local: { get: vi.fn(async () => ({ extensionEnabled: false })) },
      },
    });
    vi.stubGlobal('window', Object.assign(new EventTarget(), { setTimeout, clearTimeout }));
    vi.stubGlobal('document', new EventTarget());
    vi.stubGlobal('location', { origin: 'https://example.com', search: '' });
  });

  afterEach(() => vi.unstubAllGlobals());

  it('answers before the native stop completes because the background waits for the answer', async () => {
    const video = new FakeVideo();
    video.dataset.anime4kVideoId = 'video-1';
    const nativeStop = deferred<void>();
    const stopEnhancement = vi.fn(() => nativeStop.promise);
    vi.spyOn(NativeIsolationSession.prototype, 'findVideosDeep').mockReturnValue([video.element]);
    vi.spyOn(videoManager, 'initializeOnPage').mockResolvedValue(undefined);
    vi.spyOn(videoManager, 'getEnhancer')
      .mockReturnValue({ stopEnhancement } as unknown as VideoEnhancer);
    initializePageSession();

    const response = new Promise(resolve => {
      listener({ type: 'ANIME4K_FORCE_STOP', videoId: 'video-1' }, { id: 'extension' }, resolve);
    });

    await expect(response).resolves.toEqual({ ok: true });
    expect(stopEnhancement).toHaveBeenCalledExactlyOnceWith({ releaseClaim: false });
    nativeStop.resolve();
  });
});
