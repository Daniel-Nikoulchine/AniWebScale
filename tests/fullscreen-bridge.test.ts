// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';

const originalDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'requestFullscreen');
afterEach(() => {
  if (originalDescriptor) Object.defineProperty(Element.prototype, 'requestFullscreen', originalDescriptor);
  else Reflect.deleteProperty(Element.prototype, 'requestFullscreen');
  Reflect.deleteProperty(window, '__anime4kFullscreenBridgeInstalledV1');
  Reflect.deleteProperty(document, 'fullscreenElement');
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

async function installBridge(request: (this: Element) => Promise<void>): Promise<HTMLVideoElement> {
  vi.resetModules();
  Object.defineProperty(Element.prototype, 'requestFullscreen', { configurable: true, writable: true, value: request });
  document.body.innerHTML = '<main><h1>Other content</h1><video data-anime4k-auto-fullscreen="true"></video></main>';
  const video = document.querySelector('video')!;
  video.getBoundingClientRect = () => new DOMRect(0, 0, 320, 180);
  video.parentElement!.getBoundingClientRect = () => new DOMRect(0, 0, 1280, 900);
  await import('../src/page/fullscreen-bridge');
  return video;
}

it('uses a video-only fullscreen container and restores the DOM on exit', async () => {
  let fullscreen: Element | null = null;
  Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => fullscreen });
  const video = await installBridge(async function () {
    fullscreen = this;
    document.dispatchEvent(new Event('fullscreenchange'));
  });
  const parent = video.parentElement!;
  await video.requestFullscreen();
  expect(fullscreen).toBe(video.parentElement);
  expect(video.parentElement!.contains(document.querySelector('h1'))).toBe(false);
  expect(video.parentElement!.getAttribute('data-anime4k-player-surface')).toBe('true');
  const canvas = document.createElement('canvas');
  video.before(canvas);
  fullscreen = null;
  document.dispatchEvent(new Event('fullscreenchange'));
  expect(video.parentElement).toBe(parent);
  expect(canvas.parentElement).toBe(parent);
  expect(document.querySelector('[data-anime4k-player-surface]')).toBeNull();
});

it('restores the DOM when a fullscreen request is rejected', async () => {
  const video = await installBridge(async () => { throw new Error('Permission denied'); });
  const parent = video.parentElement;
  await expect(video.requestFullscreen()).rejects.toThrow('Permission denied');
  expect(video.parentElement).toBe(parent);
  expect(document.querySelector('[data-anime4k-player-surface]')).toBeNull();
});

it('retains a compact player and its controls for direct video requests', async () => {
  let target: Element | null = null;
  const video = await installBridge(async function () { target = this; });
  const player = video.parentElement!;
  player.getBoundingClientRect = () => new DOMRect(0, 0, 320, 180);
  player.appendChild(document.createElement('button'));
  await video.requestFullscreen();
  expect(target).toBe(player);
  expect(player.contains(video)).toBe(true);
  expect(player.querySelector('button')).not.toBeNull();
  expect(document.querySelector('[data-anime4k-player-surface]')).toBeNull();
});
