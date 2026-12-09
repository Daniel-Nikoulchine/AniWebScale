// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTemporaryPlayerSurface, watchFullscreenExit } from '../src/shared/temporary-player-surface';

let fullscreen: Element | null = null;
beforeEach(() => {
  fullscreen = null;
  Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => fullscreen });
});
afterEach(() => {
  vi.useRealTimers();
  Reflect.deleteProperty(document, 'fullscreenElement');
  document.body.innerHTML = '';
});

function makeVideo(): { video: HTMLVideoElement; parent: HTMLElement } {
  const parent = document.createElement('div');
  const video = document.createElement('video');
  parent.append(video);
  document.body.append(parent);
  video.getBoundingClientRect = () => new DOMRect(0, 0, 320, 180);
  return { video, parent };
}

describe('temporary player surface', () => {
  it('wraps the video and restores it with later siblings', () => {
    const { video, parent } = makeVideo();
    const surface = createTemporaryPlayerSurface(video);
    expect(video.parentElement).toBe(surface.root);
    expect(surface.root.parentElement).toBe(parent);
    const canvas = document.createElement('canvas');
    surface.root.append(canvas);
    surface.restore();
    expect(video.parentElement).toBe(parent);
    expect(canvas.parentElement).toBe(parent);
    expect(document.querySelector('[data-anime4k-player-surface]')).toBeNull();
    surface.restore();
    expect(video.parentElement).toBe(parent);
  });

  it('preserves the playback position across the wrap fallback', () => {
    const { video } = makeVideo();
    video.currentTime = 5;
    const surface = createTemporaryPlayerSurface(video);
    expect(video.currentTime).toBe(5);
    surface.restore();
    expect(video.currentTime).toBe(5);
  });
});

describe('fullscreen exit watch', () => {
  beforeEach(() => vi.useFakeTimers());

  function target(): HTMLElement {
    const element = document.createElement('div');
    document.body.append(element);
    return element;
  }

  it('fires once on exit via events and ignores later events', () => {
    const element = target();
    const onExit = vi.fn();
    watchFullscreenExit(element, onExit);
    fullscreen = element;
    document.dispatchEvent(new Event('fullscreenchange'));
    fullscreen = null;
    document.dispatchEvent(new Event('fullscreenchange'));
    expect(onExit).toHaveBeenCalledTimes(1);
    document.dispatchEvent(new Event('fullscreenchange'));
    expect(onExit).toHaveBeenCalledTimes(1);
  });

  it('fires via the poll when the exit event is dropped', () => {
    const element = target();
    const onExit = vi.fn();
    watchFullscreenExit(element, onExit);
    fullscreen = element;
    document.dispatchEvent(new Event('fullscreenchange'));
    fullscreen = null;
    vi.advanceTimersByTime(250);
    expect(onExit).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1000);
    expect(onExit).toHaveBeenCalledTimes(1);
  });

  it('detects entry and exit through the poll when all events are dropped', () => {
    const element = target();
    const onExit = vi.fn();
    watchFullscreenExit(element, onExit);
    fullscreen = element;
    vi.advanceTimersByTime(250);
    expect(onExit).not.toHaveBeenCalled();
    fullscreen = null;
    vi.advanceTimersByTime(250);
    expect(onExit).toHaveBeenCalledTimes(1);
  });

  it('fires via the exitFullscreen hook when events and timers are dead', async () => {
    const original = Object.getOwnPropertyDescriptor(Document.prototype, 'exitFullscreen');
    Object.defineProperty(Document.prototype, 'exitFullscreen', {
      configurable: true,
      writable: true,
      value: async () => {},
    });
    try {
      vi.resetModules();
      const fresh = await import('../src/shared/temporary-player-surface');
      const element = target();
      const onExit = vi.fn();
      const watch = fresh.watchFullscreenExit(element, onExit);
      fullscreen = element;
      watch.confirmEntry();
      fullscreen = null;
      await document.exitFullscreen();
      await Promise.resolve();
      expect(onExit).toHaveBeenCalledTimes(1);
    } finally {
      if (original) Object.defineProperty(Document.prototype, 'exitFullscreen', original);
      else Reflect.deleteProperty(Document.prototype, 'exitFullscreen');
    }
  });

  it('confirmEntry restores immediately when fullscreen was already left', () => {
    const element = target();
    const onExit = vi.fn();
    const watch = watchFullscreenExit(element, onExit);
    fullscreen = null;
    watch.confirmEntry();
    expect(onExit).toHaveBeenCalledTimes(1);
  });

  it('stop cancels without firing', () => {
    const element = target();
    const onExit = vi.fn();
    const watch = watchFullscreenExit(element, onExit);
    fullscreen = element;
    document.dispatchEvent(new Event('fullscreenchange'));
    watch.stop();
    fullscreen = null;
    document.dispatchEvent(new Event('fullscreenchange'));
    vi.advanceTimersByTime(1000);
    expect(onExit).not.toHaveBeenCalled();
  });

  it('ignores an exit before entry', () => {
    const element = target();
    const onExit = vi.fn();
    const watch = watchFullscreenExit(element, onExit);
    fullscreen = null;
    document.dispatchEvent(new Event('fullscreenchange'));
    vi.advanceTimersByTime(1000);
    expect(onExit).not.toHaveBeenCalled();
    watch.stop();
  });
});
