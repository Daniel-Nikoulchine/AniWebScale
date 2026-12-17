import { afterEach, describe, expect, it, vi } from 'vitest';
import { Renderer } from '../src/core/renderer';

interface ImportRenderer {
  video: HTMLVideoElement;
  device: GPUDevice;
  videoFrameTexture: GPUTexture;
  useImageBitmap: boolean;
  bitmapFrames: number;
  copyCurrentVideoFrame(): Promise<void> | undefined;
}

function makeRenderer() {
  const renderer = Object.create(Renderer.prototype) as ImportRenderer;
  renderer.video = { videoWidth: 1280, videoHeight: 720 } as HTMLVideoElement;
  renderer.videoFrameTexture = {} as GPUTexture;
  renderer.useImageBitmap = false;
  renderer.bitmapFrames = 0;
  const copy = vi.fn<GPUQueue['copyExternalImageToTexture']>();
  renderer.device = { queue: { copyExternalImageToTexture: copy } } as unknown as GPUDevice;
  const bitmap = { close: vi.fn() };
  const capture = vi.fn(async () => bitmap);
  vi.stubGlobal('createImageBitmap', capture);
  return { renderer, copy, bitmap, capture };
}

afterEach(() => vi.unstubAllGlobals());

describe('renderer video frame import', () => {
  it('imports readable video synchronously without taking a bitmap', () => {
    const { renderer, copy, capture } = makeRenderer();
    expect(renderer.copyCurrentVideoFrame()).toBeUndefined();
    expect(copy).toHaveBeenCalledWith(
      { source: renderer.video }, { texture: renderer.videoFrameTexture }, [1280, 720, 1],
    );
    expect(capture).not.toHaveBeenCalled();
  });

  it('falls back to a bitmap and retries direct import on the 60th fallback frame', async () => {
    const { renderer, copy, capture, bitmap } = makeRenderer();
    copy.mockImplementationOnce(() => { throw new Error('Video import unsupported'); });
    await renderer.copyCurrentVideoFrame();
    expect(capture).toHaveBeenCalledWith(renderer.video);
    expect(copy).toHaveBeenLastCalledWith(
      { source: bitmap }, { texture: renderer.videoFrameTexture }, [1280, 720, 1],
    );
    expect(bitmap.close).toHaveBeenCalledOnce();
    expect(renderer.useImageBitmap).toBe(true);
    renderer.bitmapFrames = 59;
    expect(renderer.copyCurrentVideoFrame()).toBeUndefined();
    expect(renderer.useImageBitmap).toBe(false);
    expect(capture).toHaveBeenCalledOnce();
  });

  it('propagates protected-source errors instead of attempting a bitmap', () => {
    const { renderer, copy, capture } = makeRenderer();
    copy.mockImplementationOnce(() => { throw new DOMException('Protected source', 'SecurityError'); });
    expect(() => renderer.copyCurrentVideoFrame()).toThrow('Protected source');
    expect(capture).not.toHaveBeenCalled();
  });
});
