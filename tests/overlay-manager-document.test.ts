// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OverlayManager, runnerLabelForStats, showEnhancementNotification } from '../src/core/overlay-manager';
import { makeVideo, resetDocument } from './dom-fixtures';

const resizeObservers: FakeResizeObserver[] = [];
const createdManagers: OverlayManager[] = [];

class FakeResizeObserver {
  readonly observe = vi.fn();
  readonly disconnect = vi.fn();
  readonly unobserve = vi.fn();

  constructor(readonly callback: ResizeObserverCallback) {
    resizeObservers.push(this);
  }
}

function trackOverlay(video: HTMLVideoElement): OverlayManager {
  const manager = OverlayManager.create(video);
  createdManagers.push(manager);
  return manager;
}

beforeEach(() => {
  resizeObservers.length = 0;
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
});

afterEach(() => {
  for (const manager of createdManagers.splice(0)) manager.destroy();
  resetDocument();
});

describe('OverlayManager construction and positioning', () => {
  it('places the host in the body and positions it over a visible video', () => {
    const player = document.createElement('div');
    document.body.appendChild(player);
    const video = makeVideo({ x: 10, y: 20, width: 640, height: 360 });
    video.dataset.anime4kVideoId = 'overlay-1';
    player.appendChild(video);

    trackOverlay(video).showCanvas();

    const host = document.querySelector('[data-anime4k-overlay-host="overlay-1"]') as HTMLElement;
    expect(host).not.toBeNull();
    expect(document.body.contains(host)).toBe(true);
    expect(host.style.display).toBe('block');
    expect(host.style.top).toBe('20px');
    expect(host.style.left).toBe('10px');
    expect(host.style.width).toBe('640px');
    expect(host.style.height).toBe('360px');
    expect(resizeObservers).toHaveLength(1);
    expect(resizeObservers[0]?.observe).toHaveBeenCalledWith(video);
  });

  it('keeps the host hidden for a video below the minimum size', () => {
    const video = makeVideo({ width: 100, height: 100 });
    document.body.appendChild(video);

    trackOverlay(video).showCanvas();

    const host = document.querySelector('[data-anime4k-overlay-host]') as HTMLElement;
    expect(host.style.display).toBe('none');
  });

  it('measures the layout only while it has something to show', () => {
    const video = makeVideo({ width: 640, height: 360 });
    document.body.appendChild(video);
    const measure = vi.spyOn(video, 'getBoundingClientRect');
    const requestFrame = vi.spyOn(window, 'requestAnimationFrame');
    const manager = trackOverlay(video);
    const host = document.querySelector('[data-anime4k-overlay-host]') as HTMLElement;

    window.dispatchEvent(new Event('scroll'));
    expect(requestFrame).not.toHaveBeenCalled();
    expect(measure).not.toHaveBeenCalled();
    expect(host.style.display).toBe('none');

    manager.setStats({ fps: 24, renderMs: 2, droppedFrames: 0, warning: false });
    expect(host.style.display).toBe('block');
    expect(host.style.width).toBe('640px');
    window.dispatchEvent(new Event('scroll'));
    expect(requestFrame).toHaveBeenCalledOnce();

    manager.setStats(null);
    expect(host.style.display).toBe('none');
  });

  it('shows the host again after a disconnected video reconnects', () => {
    const video = makeVideo({ width: 640, height: 360 });
    document.body.appendChild(video);
    const manager = trackOverlay(video);
    manager.showCanvas();
    const host = document.querySelector('[data-anime4k-overlay-host]') as HTMLElement;
    expect(host.style.display).toBe('block');

    vi.useFakeTimers();
    video.remove();
    manager.showCanvas();
    expect(host.style.display).toBe('none');

    document.body.appendChild(video);
    vi.advanceTimersByTime(1000);
    expect(host.style.display).toBe('block');
  });
});

describe('OverlayManager canvas lifecycle', () => {
  it('creates, sizes, shows and hides the canvas and restores video opacity', () => {
    const video = makeVideo({ width: 640, height: 360 });
    const parent = document.createElement('div');
    parent.appendChild(video);
    document.body.appendChild(parent);
    const manager = trackOverlay(video);

    const canvas = manager.getCanvas();
    expect(manager.getCanvas()).toBe(canvas);
    expect(canvas.getAttribute('aria-hidden')).toBe('true');
    expect(canvas.style.visibility).toBe('hidden');
    expect(manager.sizeCanvas(640, 360)).toBe(true);
    expect(manager.sizeCanvas(640, 360)).toBe(false);
    expect(manager.canvasSize()).toEqual({ width: 640, height: 360 });
    expect(manager.isCanvasVisible).toBe(false);

    manager.showCanvas();
    expect(canvas.parentNode).toBe(parent);
    expect(canvas.style.visibility).toBe('visible');
    expect(manager.isCanvasVisible).toBe(true);
    expect(video.style.opacity).toBe('0');

    manager.hideCanvas();
    expect(canvas.parentNode).toBeNull();
    expect(manager.isCanvasVisible).toBe(false);
    expect(video.style.opacity).toBe('');

    manager.hideCanvas();
    expect(video.style.opacity).toBe('');
  });

  it('stays idle on scroll after its canvas size was inspected', () => {
    const video = makeVideo({ width: 640, height: 360 });
    document.body.appendChild(video);
    const manager = trackOverlay(video);
    const requestFrame = vi.spyOn(window, 'requestAnimationFrame');

    expect(manager.canvasSize()).toEqual({ width: 0, height: 0 });
    window.dispatchEvent(new Event('scroll'));

    expect(requestFrame).not.toHaveBeenCalled();
  });

  it('replaces the previous manager for the same video id', () => {
    const video = makeVideo({ width: 640, height: 360 });
    video.dataset.anime4kVideoId = 'duplicate-video';
    document.body.appendChild(video);

    trackOverlay(video);
    trackOverlay(video);

    expect(document.querySelectorAll('[data-anime4k-overlay-host="duplicate-video"]')).toHaveLength(1);
  });

  it('detaches the host and canvas and restores opacity', () => {
    const video = makeVideo({ width: 640, height: 360 });
    document.body.appendChild(video);
    const manager = trackOverlay(video);
    const canvas = manager.getCanvas();
    manager.showCanvas();

    manager.detach();

    expect(document.querySelector('[data-anime4k-overlay-host]')).toBeNull();
    expect(canvas.parentNode).toBeNull();
    expect(video.style.opacity).toBe('');
  });

  it('reattaches to a replacement video and conceals the canvas', () => {
    const parent1 = document.createElement('div');
    const video1 = makeVideo({ width: 640, height: 360 });
    video1.dataset.anime4kVideoId = 'reattach-video';
    parent1.appendChild(video1);
    document.body.appendChild(parent1);
    const manager = trackOverlay(video1);
    const canvas = manager.getCanvas();
    manager.showCanvas();

    const parent2 = document.createElement('div');
    const video2 = makeVideo({ width: 640, height: 360 });
    parent2.appendChild(video2);
    document.body.appendChild(parent2);
    manager.reattach(video2);

    expect(video2.dataset.anime4kVideoId).toBe('reattach-video');
    expect(canvas.parentNode).toBe(parent2);
    expect(canvas.style.visibility).toBe('hidden');
    expect(manager.isCanvasVisible).toBe(false);
    expect(video1.style.opacity).toBe('');
  });

  it('destroys only once', () => {
    const video = makeVideo({ width: 640, height: 360 });
    document.body.appendChild(video);
    const manager = trackOverlay(video);

    manager.destroy();
    expect(document.querySelector('[data-anime4k-overlay-host]')).toBeNull();
    expect(() => manager.destroy()).not.toThrow();
  });
});

function overlayWithPanel(): { overlay: OverlayManager; panel: HTMLDivElement } {
  const video = makeVideo({ width: 640, height: 360 });
  document.body.appendChild(video);
  const overlay = trackOverlay(video);
  return { overlay, panel: (overlay as unknown as { statsPanel: HTMLDivElement }).statsPanel };
}

describe('OverlayManager stats', () => {
  it('shows plain stats and the overloaded class, then clears on null', () => {
    const { overlay, panel } = overlayWithPanel();

    overlay.setStats({ fps: 60, renderMs: 4.5, droppedFrames: 3, warning: false });
    expect(panel.hidden).toBe(false);
    expect(panel.textContent).toBe('60.0 FPS  4.5 ms  3 dropped');
    expect(panel.classList.contains('overloaded')).toBe(false);

    overlay.setStats({ fps: 60, renderMs: 4.5, droppedFrames: 3, warning: true });
    expect(panel.classList.contains('overloaded')).toBe(true);

    overlay.setStats(null);
    expect(panel.hidden).toBe(true);
    expect(panel.textContent).toBe('');
  });

  it('shows enhanced frame counts and runner details for RealESRGAN stats', () => {
    const { overlay, panel } = overlayWithPanel();

    overlay.setStats({
      fps: 60,
      renderMs: 4.5,
      droppedFrames: 3,
      warning: false,
      realesrgan: {
        readbackMs: 1.2,
        inferMs: 5.6,
        composeMs: 0.8,
        runnerPct: 80,
        gpuComposePct: 70,
        nativePct: 10,
        precision: 'int8',
        count: 42,
        enhancedFps: 30.5,
      },
    });

    expect(panel.children).toHaveLength(2);
    expect(panel.children[0]?.textContent).toBe('60.0 present / 30.5 enhance FPS  4.5 ms  3 dropped (42 enhanced)');
    expect(panel.children[1]?.textContent).toBe('readback 1.2ms  infer 5.6ms  compose 0.8ms (gpu, runner, INT8)');
  });

  it('falls back to the plain head and FP32 when enhanced counts are absent', () => {
    const { overlay, panel } = overlayWithPanel();

    overlay.setStats({
      fps: 60,
      renderMs: 4.5,
      droppedFrames: 3,
      warning: false,
      realesrgan: {
        readbackMs: 1,
        inferMs: 2,
        composeMs: 3,
        runnerPct: 10,
        gpuComposePct: 10,
        nativePct: 90,
        count: 7,
      },
    });

    expect(panel.children[0]?.textContent).toBe('60.0 FPS  4.5 ms  3 dropped');
    expect(panel.children[1]?.textContent).toBe('readback 1.0ms  infer 2.0ms  compose 3.0ms (cpu, native-gpu, FP32)');
  });

  it('labels the majority runner at the 50 percent boundary', () => {
    expect(runnerLabelForStats({ nativePct: 50, runnerPct: 100 })).toBe('native-gpu');
    expect(runnerLabelForStats({ nativePct: 49, runnerPct: 50 })).toBe('runner');
    expect(runnerLabelForStats({ nativePct: 49, runnerPct: 49 })).toBe('main');
  });
});

describe('showEnhancementNotification', () => {
  it('deduplicates repeats, allows a new message and removes notifications after eight seconds', () => {
    vi.useFakeTimers();

    showEnhancementNotification('unique first notice');
    showEnhancementNotification('unique first notice');
    showEnhancementNotification('unique second notice');

    const notices = Array.from(document.body.children)
      .filter(element => element.textContent?.startsWith('Anime4K:'));
    expect(notices).toHaveLength(2);
    expect(notices[0]?.textContent).toBe('Anime4K: unique first notice');
    expect(notices[1]?.textContent).toBe('Anime4K: unique second notice');

    vi.advanceTimersByTime(8000);
    expect(Array.from(document.body.children)
      .filter(element => element.textContent?.startsWith('Anime4K:'))).toHaveLength(0);
  });
});
