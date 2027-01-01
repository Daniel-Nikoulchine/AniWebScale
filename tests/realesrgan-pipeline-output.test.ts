import { describe, expect, it, vi } from 'vitest';
import { RealEsrganPipelineOutput } from '../src/core/realesrgan-pipeline-output';
import { RealEsrganBufferPool } from '../src/shared/realesrgan-buffer-pool';
import type { ContentRect } from '../src/shared/realesrgan-letterbox';

function makePipelineOutput(options: {
  outputWidth?: number;
  outputHeight?: number;
  inferenceWidth?: number;
  inferenceHeight?: number;
} = {}) {
  const outputWidth = options.outputWidth ?? 64;
  const outputHeight = options.outputHeight ?? 64;
  const writeTexture = vi.fn();
  const device = { queue: { writeTexture } };
  const texture = {
    width: outputWidth,
    height: outputHeight,
    format: 'rgba8unorm',
    createView: vi.fn(() => ({})),
    destroy: vi.fn(),
  };
  const notePresentedDropped = vi.fn();
  const output = new RealEsrganPipelineOutput(
    device as never,
    texture as never,
    outputWidth,
    outputHeight,
    options.inferenceWidth ?? outputWidth,
    options.inferenceHeight ?? outputHeight,
    new RealEsrganBufferPool(),
    notePresentedDropped,
  );
  return { output, writeTexture, notePresentedDropped, texture };
}

describe('RealEsrganPipelineOutput', () => {
  it('writes a tight RGBA result directly at the origin', () => {
    const { output, writeTexture, texture } = makePipelineOutput({ outputWidth: 64, outputHeight: 64 });
    const rgba = new Uint8Array(64 * 3 * 4).fill(7) as Uint8Array<ArrayBuffer>;

    output.writeRgbaResult(rgba, 64, 3);

    expect(writeTexture).toHaveBeenCalledOnce();
    expect(writeTexture.mock.calls[0]?.[0]).toEqual({ texture, origin: { x: 0, y: 0 } });
    expect(writeTexture.mock.calls[0]?.[1]).toBe(rgba);
    expect(writeTexture.mock.calls[0]?.[2]).toEqual({ bytesPerRow: 256, rowsPerImage: 3 });
    expect(writeTexture.mock.calls[0]?.[3]).toEqual([64, 3, 1]);
  });

  it('uploads odd-width RGBA subviews directly with tight rows', () => {
    const { output, writeTexture } = makePipelineOutput({ outputWidth: 33, outputHeight: 2 });
    const rgba = new Uint8Array(268).subarray(4);

    output.writeRgbaResult(rgba, 33, 2);

    expect(writeTexture).toHaveBeenCalledOnce();
    expect(writeTexture.mock.calls[0]?.[1]).toBe(rgba);
    expect(writeTexture.mock.calls[0]?.[2]).toEqual({ bytesPerRow: 132, rowsPerImage: 2 });
    expect(writeTexture.mock.calls[0]?.[3]).toEqual([33, 2, 1]);
  });

  it('pastes a cropped result and fills the bars only when the crop key changes', () => {
    const { output, writeTexture } = makePipelineOutput({
      outputWidth: 256, outputHeight: 256, inferenceWidth: 64, inferenceHeight: 64,
    });
    const crop: ContentRect = { x: 16, y: 16, width: 32, height: 32 };
    const rgba = new Uint8Array(128 * 128 * 4).fill(3) as Uint8Array<ArrayBuffer>;

    output.presentCroppedResult(rgba, 128, 128, crop, 0, 0);

    expect(writeTexture).toHaveBeenCalledTimes(5);
    expect(writeTexture.mock.calls.map(call => (call[0] as { origin: { x: number; y: number } }).origin))
      .toEqual([
        { x: 64, y: 64 },
        { x: 0, y: 0 },
        { x: 0, y: 192 },
        { x: 0, y: 64 },
        { x: 192, y: 64 },
      ]);
    expect(writeTexture.mock.calls.map(call => call[3])).toEqual([
      [128, 128, 1],
      [256, 64, 1],
      [256, 64, 1],
      [64, 128, 1],
      [64, 128, 1],
    ]);
    const topBar = writeTexture.mock.calls[1]?.[1] as Uint8Array;
    expect(topBar).toHaveLength(1024 * 64);
    expect(Array.from(topBar.subarray(0, 4))).toEqual([0, 0, 0, 255]);
    expect(topBar[topBar.length - 1]).toBe(255);

    output.presentCroppedResult(rgba, 128, 128, crop, 0, 0);
    expect(writeTexture).toHaveBeenCalledTimes(6);
  });

  it('rejects a cropped result that does not match its transport target', () => {
    const { output, writeTexture } = makePipelineOutput({
      outputWidth: 256, outputHeight: 256, inferenceWidth: 64, inferenceHeight: 64,
    });
    const rgba = new Uint8Array(16) as Uint8Array<ArrayBuffer>;

    expect(() => output.presentCroppedResult(
      rgba, 2, 2, { x: 0, y: 0, width: 64, height: 64 }, 128, 128,
    )).toThrow('RealESRGAN crop result 2x2 does not match its transport target 128x128.');
    expect(writeTexture).not.toHaveBeenCalled();
  });

  it('drops unfittable crops, resets the counter on success and fails after four consecutive skips', () => {
    const { output, writeTexture, notePresentedDropped } = makePipelineOutput({
      outputWidth: 256, outputHeight: 256, inferenceWidth: 64, inferenceHeight: 64,
    });
    const skipCrop: ContentRect = { x: 48, y: 0, width: 16, height: 64 };
    const rgba = new Uint8Array(256 * 256 * 4) as Uint8Array<ArrayBuffer>;

    output.presentCroppedResult(rgba, 256, 256, skipCrop, 0, 0);
    output.presentCroppedResult(rgba, 256, 256, skipCrop, 0, 0);
    expect(notePresentedDropped).toHaveBeenCalledTimes(2);
    expect(writeTexture).not.toHaveBeenCalled();

    output.presentCroppedResult(rgba, 256, 256, { x: 0, y: 0, width: 64, height: 64 }, 0, 0);
    expect(writeTexture).toHaveBeenCalledOnce();

    output.presentCroppedResult(rgba, 256, 256, skipCrop, 0, 0);
    output.presentCroppedResult(rgba, 256, 256, skipCrop, 0, 0);
    output.presentCroppedResult(rgba, 256, 256, skipCrop, 0, 0);
    expect(() => output.presentCroppedResult(rgba, 256, 256, skipCrop, 0, 0))
      .toThrow('RealESRGAN crop result 256x256 cannot be presented in 256x256 (4 consecutive skips).');
    expect(notePresentedDropped).toHaveBeenCalledTimes(6);
    expect(writeTexture).toHaveBeenCalledOnce();
  });

  it('resets the crop skip counter on a direct RGBA write', () => {
    const { output, notePresentedDropped } = makePipelineOutput({
      outputWidth: 256, outputHeight: 256, inferenceWidth: 64, inferenceHeight: 64,
    });
    const skipCrop: ContentRect = { x: 48, y: 0, width: 16, height: 64 };
    const rgba = new Uint8Array(256 * 256 * 4) as Uint8Array<ArrayBuffer>;

    output.presentCroppedResult(rgba, 256, 256, skipCrop, 0, 0);
    output.presentCroppedResult(rgba, 256, 256, skipCrop, 0, 0);
    output.presentCroppedResult(rgba, 256, 256, skipCrop, 0, 0);
    output.writeRgbaResult(rgba, 256, 256);
    output.presentCroppedResult(rgba, 256, 256, skipCrop, 0, 0);
    output.presentCroppedResult(rgba, 256, 256, skipCrop, 0, 0);
    output.presentCroppedResult(rgba, 256, 256, skipCrop, 0, 0);

    expect(notePresentedDropped).toHaveBeenCalledTimes(6);
  });

  it('stretches planar RGB with nearest neighbor sampling and clamping', () => {
    const { output, writeTexture, texture } = makePipelineOutput({ outputWidth: 4, outputHeight: 2 });
    const planar = new Float32Array([
      1, 0, 0.5, 2,
      0, 1, -1, 0.25,
      0.5, 0.25, 1, 0,
    ]);

    output.stretchNearestNeighbor(planar, 2, 2);

    expect(writeTexture).toHaveBeenCalledOnce();
    expect(writeTexture.mock.calls[0]?.[0]).toEqual({ texture });
    const source = writeTexture.mock.calls[0]?.[1] as Uint8Array;
    expect(Array.from(source.subarray(0, 16))).toEqual([
      255, 0, 128, 255, 255, 0, 128, 255, 0, 255, 64, 255, 0, 255, 64, 255,
    ]);
    expect(Array.from(source.subarray(16, 32))).toEqual([
      128, 0, 255, 255, 128, 0, 255, 255, 255, 64, 0, 255, 255, 64, 0, 255,
    ]);
    expect(writeTexture.mock.calls[0]?.[2]).toEqual({ bytesPerRow: 16, rowsPerImage: 2 });
    expect(writeTexture.mock.calls[0]?.[3]).toEqual([4, 2, 1]);
  });
});
