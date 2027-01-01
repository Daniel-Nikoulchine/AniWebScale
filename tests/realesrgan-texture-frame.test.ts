import { afterEach, describe, expect, it, vi } from 'vitest';
import { RealEsrganTextureFrame } from '../src/core/realesrgan-texture-frame';
import { LETTERBOX_REDETECT_INTERVAL } from '../src/shared/realesrgan-letterbox';

const full = { x: 0, y: 0, width: 193, height: 109 };

const UNIFORM_USAGE = 16;

function frame(denseQueue = false) {
  vi.stubGlobal('GPUBufferUsage', { STORAGE: 1, COPY_SRC: 2, COPY_DST: 4, UNIFORM: UNIFORM_USAGE });
  const device = {
    createBuffer: () => ({ destroy: vi.fn() }),
    createComputePipeline: () => ({ getBindGroupLayout: () => ({}) }),
    createShaderModule: () => ({}),
    createBindGroup: () => ({}),
    createSampler: () => ({}),
    queue: { writeBuffer: vi.fn() },
  } as unknown as GPUDevice;
  const source = { ...full, createView: () => ({}) } as unknown as GPUTexture;
  return new RealEsrganTextureFrame(device, source, denseQueue);
}

afterEach(() => vi.unstubAllGlobals());

describe('RealESRGAN texture updates', () => {
  it('keeps crop checks and alternates history buffers during dense bursts and resumes scanning after a hold', () => {
    const texture = frame(true);
    const copy = vi.fn();
    const encoder = {
      clearBuffer: vi.fn(),
      copyBufferToBuffer: copy,
      beginComputePass: () => ({
        setPipeline: vi.fn(), setBindGroup: vi.fn(), dispatchWorkgroups: vi.fn(), end: vi.fn(),
      }),
    } as unknown as GPUCommandEncoder;
    const staging = {} as GPUBuffer;
    const scan = new Uint32Array([193, 109, 193, 109, 193, 109, 193, 109, 0, 0]);
    for (let i = 0; i <= LETTERBOX_REDETECT_INTERVAL; i++) {
      expect(texture.encode(encoder, staging)).toBe(false);
      texture.plan(scan);
      texture.markPresented(full);
    }
    copy.mockClear();
    const initial = texture.pixels;
    for (let i = 0; i < 4; i++) {
      expect(texture.encode(encoder, staging)).toBe(true);
      expect(texture.pixels === initial).toBe(i % 2 === 1);
    }
    expect(copy).not.toHaveBeenCalled();
    expect(texture.encode(encoder, staging)).toBe(false);
    expect(texture.plan(new Uint32Array(10))).toBeNull();
    expect(texture.encode(encoder, staging)).toBe(false);
    texture.plan(scan);
    texture.markPresented(null);
    expect(texture.encode(encoder, staging)).toBe(false);
    texture.destroy();
  });

  it('holds only a successfully presented image and recovers after a failed update', () => {
    const texture = frame();
    const empty = new Uint32Array(10);
    expect(texture.plan(empty)).toEqual({ crop: full, changed: full });
    texture.markPresented(full);
    expect(texture.plan(empty)).toBeNull();
    const corner = new Uint32Array([1, 1, 193, 109, 1, 1, 193, 109]);
    expect(texture.plan(corner)?.changed).toEqual({ x: 192, y: 108, width: 1, height: 1 });
    texture.markPresented(null);
    expect(texture.plan(empty)).toEqual({ crop: full, changed: full });
    texture.destroy();
  });

  it.each([
    [64, 1, 0, { x: 18, y: 0, width: 156, height: 109 }],
    [63, -1, 0, { x: 19, y: 0, width: 156, height: 109 }],
    [62, 0, 1, { x: 0, y: 18, width: 193, height: 72 }],
    [61, 0, -1, { x: 0, y: 19, width: 193, height: 72 }],
  ] as const)('reuses only the verified interior for displacement code %i', (code, dx, dy, reuse) => {
    const texture = frame();
    const scan = new Uint32Array([193, 109, 193, 109, 193, 109, 193, 109, code, 0]);
    expect(texture.plan(scan)?.changed).toEqual(full);
    texture.markPresented(full);
    expect(texture.plan(scan)?.changed).toEqual({ dx, dy, reuse });
    scan[9] = 1;
    expect(texture.plan(scan)?.changed).toEqual(full);
    texture.destroy();
  });

  it('redraws on crop adoption and expansion, clipping intervening updates to content', () => {
    const texture = frame();
    const crop = { x: 0, y: 10, width: 193, height: 89 };
    const bars = new Uint32Array([0, 0, 0, 0, 193, 99, 193, 99]);
    texture.markPresented(full);
    for (let i = 0; i < LETTERBOX_REDETECT_INTERVAL; i++) {
      expect(texture.plan(bars)).toBeNull();
    }
    expect(texture.plan(bars)).toEqual({ crop, changed: crop });
    texture.markPresented(crop);
    expect(texture.plan(bars)).toBeNull();
    expect(texture.plan(new Uint32Array([193, 109, 5, 7, 193, 99, 193, 99]))).toBeNull();
    expect(texture.plan(new Uint32Array([193, 109, 5, 11, 193, 99, 193, 99]))?.changed)
      .toEqual({ x: 0, y: 10, width: 5, height: 1 });
    const grown = { x: 0, y: 10, width: 193, height: 99 };
    expect(texture.plan(new Uint32Array([1, 1, 193, 109, 193, 99, 193, 109])))
      .toEqual({ crop: grown, changed: grown });
    texture.markPresented(grown);
    expect(texture.plan(new Uint32Array([193, 109, 193, 109, 193, 109, 193, 109])))
      .toEqual({ crop: full, changed: full });
    texture.destroy();
  });
});
