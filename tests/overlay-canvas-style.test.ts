// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { OverlayManager } from '../src/core/overlay-manager';

describe('overlay canvas styles', () => {
  it('keeps the canvas click-through and mirrors the video layout properties', () => {
    const parent = document.createElement('div');
    const video = document.createElement('video');
    const host = document.createElement('div');
    parent.append(video, host);
    document.body.append(parent);
    Object.assign(video.style, { objectFit: 'cover', objectPosition: '10% 20%', zIndex: '7', position: 'absolute' });
    vi.spyOn(video, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 640, 360));
    const canvas = document.createElement('canvas');
    const overlay = Object.assign(Object.create(OverlayManager.prototype), {
      video, host, canvas, destroyed: false, canvasVisible: true, reconnectTimer: null,
    });

    overlay.updatePosition();

    expect(canvas.style.pointerEvents).toBe('none');
    expect(canvas.style.objectFit).toBe('cover');
    expect(canvas.style.objectPosition).toBe('10% 20%');
    expect(canvas.style.zIndex).toBe('7');
    expect(host.style.width).toBe('640px');
  });
});
