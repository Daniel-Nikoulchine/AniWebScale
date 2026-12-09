// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ANIME4K_APPLIED_ATTR } from '../src/constants';
import { initializeOnPage, reapplySettings } from '../src/core/video-manager';
import { getEnhancer } from '../src/core/video-manager';

const harness = vi.hoisted(() => ({ nextId: 0 }));
vi.mock('../src/core/video-enhancer', () => ({
  VideoEnhancer: {
    create(initialVideo: HTMLVideoElement) {
      let video = initialVideo;
      const id = `video-${++harness.nextId}`;
      return {
        isDestroyed: false,
        getVideoElement: () => video,
        getVideoId: () => id,
        detach: () => video.removeAttribute('data-anime4k-applied'),
        reattach: (replacement: HTMLVideoElement) => {
          video = replacement;
          return Promise.resolve();
        },
        destroy: () => undefined,
      };
    },
  },
}));

const storageGet = vi.fn(async () => ({ extensionEnabled: true }));
beforeEach(() => {
  vi.useFakeTimers();
  harness.nextId = 0;
  storageGet.mockResolvedValue({ extensionEnabled: true });
  vi.stubGlobal('chrome', { storage: { local: { get: storageGet } } });
  document.body.innerHTML = '<div id="player"><video src="https://cdn.example/a.mp4"></video></div><div id="other"></div>';
});
afterEach(async () => {
  storageGet.mockResolvedValue({ extensionEnabled: false });
  await reapplySettings();
  document.body.replaceChildren();
  await Promise.resolve();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function activeVideo(): Promise<HTMLVideoElement> {
  await initializeOnPage();
  const video = document.querySelector('video');
  if (!video) throw new Error('Missing video fixture.');
  video.setAttribute(ANIME4K_APPLIED_ATTR, 'true');
  expect(getEnhancer(video)?.getVideoId()).toBe('video-1');
  return video;
}

describe('video replacement', () => {
  it.each(['replaceChild', 'insert-before-remove'] as const)(
    'retains the active video identity after %s', async operation => {
      const video = await activeVideo();
      const parent = video.parentElement;
      if (!parent) throw new Error('Missing player fixture.');
      const replacement = document.createElement('video');
      replacement.src = video.src;
      if (operation === 'replaceChild') {
        parent.replaceChild(replacement, video);
      } else {
        parent.insertBefore(replacement, video);
        video.remove();
      }
      await Promise.resolve();
      await Promise.resolve();
      expect(getEnhancer(replacement)?.getVideoId()).toBe('video-1');
      expect(getEnhancer(replacement)?.getVideoElement()).toBe(replacement);
    },
  );

  it('retains the enhancer when the connected player is moved', async () => {
    const video = await activeVideo();
    document.getElementById('other')?.appendChild(video);
    await Promise.resolve();
    expect(getEnhancer(video)?.getVideoId()).toBe('video-1');
    expect(video.getAttribute(ANIME4K_APPLIED_ATTR)).toBe('true');
  });

  it('creates a separate enhancer for a different source', async () => {
    const video = await activeVideo();
    const replacement = document.createElement('video');
    replacement.src = 'https://cdn.example/b.mp4';
    video.replaceWith(replacement);
    await Promise.resolve();
    expect(getEnhancer(replacement)?.getVideoId()).toBe('video-2');
  });
});
