import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RealEsrganBufferPool } from '../src/shared/realesrgan-buffer-pool';
import { planReadback, unpackReadback, unpackReadbackToPlanarRgb, copyMappedRange } from '../src/shared/realesrgan-readback';
import { RealEsrganFrameScheduler } from '../src/shared/realesrgan-pacing';
import { RealEsrganFrameJobRunner } from '../src/core/realesrgan-frame-job';
import { createRealEsrganPipelineClass } from '../src/core/realesrgan-pipeline';

describe('RealEsrganBufferPool', () => {
  it('reuses a released buffer of the same size', () => {
    const pool = new RealEsrganBufferPool(2);
    const a = pool.acquire(1024);
    pool.release(a);
    const b = pool.acquire(1024);
    expect(b).toBe(a);
  });

  it('caps pooled buffers per size', () => {
    const pool = new RealEsrganBufferPool(2);
    const bufs = [new ArrayBuffer(64), new ArrayBuffer(64), new ArrayBuffer(64)];
    for (const b of bufs) pool.release(b);
    expect(pool.acquire(64)).toBe(bufs[1]);
    expect(pool.acquire(64)).toBe(bufs[0]);
    expect(pool.acquire(64)).not.toBe(bufs[2]);
    const big = new ArrayBuffer(128);
    pool.release(big);
    expect(pool.acquire(128)).toBe(big);
  });

  it('clear() drops all pooled buffers', () => {
    const pool = new RealEsrganBufferPool();
    const a = new ArrayBuffer(32);
    const b = new ArrayBuffer(32);
    pool.release(a);
    pool.release(b);
    pool.clear();
    const again = pool.acquire(32);
    expect(again).not.toBe(a);
    expect(again).not.toBe(b);
  });

  it('acquires fresh buffer when pool misses', () => {
    const pool = new RealEsrganBufferPool();
    const a = pool.acquire(100);
    const b = pool.acquire(200);
    expect(a.byteLength).toBe(100);
    expect(b.byteLength).toBe(200);
    expect(a).not.toBe(b);
  });

  it('ignores a double release instead of aliasing one buffer twice', () => {
    const pool = new RealEsrganBufferPool(2);
    const a = pool.acquire(1024);
    pool.release(a);
    pool.release(a);
    const first = pool.acquire(1024);
    const second = pool.acquire(1024);
    expect(first).toBe(a);
    expect(second).not.toBe(a);
    expect(second.byteLength).toBe(1024);
  });
});

describe('planReadback / unpackReadback', () => {
  it('aligns bytesPerRow to 256', () => {
    const plan = planReadback(640, 480, 'rgba8unorm');
    expect(plan.bytesPerRow % 256).toBe(0);
    expect(plan.byteLength).toBe(plan.bytesPerRow * 480);
    expect(plan.bytesPerRow).toBe(2560);
    const plan2 = planReadback(641, 480, 'rgba8unorm');
    expect(plan2.bytesPerRow).toBe(2816);
  });

  it('strips padding for rgba8unorm', () => {
    const width = 2, height = 2;
    const plan = planReadback(width, height, 'rgba8unorm');
    const padded = new Uint8Array(plan.byteLength).fill(0xcc);
    const pixels = new Uint8Array([10, 20, 30, 255, 40, 50, 60, 255, 70, 80, 90, 255, 100, 110, 120, 255]);
    for (let row = 0; row < height; row += 1) {
      padded.set(pixels.subarray(row * width * 4, (row + 1) * width * 4), row * plan.bytesPerRow);
    }
    const unpacked = unpackReadback(padded, width, height, 'rgba8unorm');
    expect(unpacked).toEqual(pixels);
  });

  it('fills a caller-owned buffer instead of allocating', () => {
    const width = 3, height = 2;
    const plan = planReadback(width, height, 'rgba8unorm');
    const padded = new Uint8Array(plan.byteLength);
    const pixels = new Uint8Array(width * height * 4);
    for (let i = 0; i < pixels.length; i += 1) pixels[i] = i % 251;
    for (let row = 0; row < height; row += 1) {
      padded.set(pixels.subarray(row * width * 4, (row + 1) * width * 4), row * plan.bytesPerRow);
    }
    const out = new Uint8Array(width * height * 4).fill(0xaa);
    expect(unpackReadback(padded, width, height, 'rgba8unorm', out)).toBe(out);
    expect(out).toEqual(pixels);
  });

  it('bulk-copies into a reused buffer when rows have no padding', () => {
    const width = 64, height = 3;
    const plan = planReadback(width, height, 'rgba8unorm');
    expect(plan.bytesPerRow).toBe(width * 4);
    const backing = new Uint8Array(4 + plan.byteLength);
    const padded = backing.subarray(4);
    for (let i = 0; i < padded.length; i += 1) padded[i] = i % 251;
    const out = new Uint8Array(width * height * 4).fill(0xaa);
    expect(unpackReadback(padded, width, height, 'rgba8unorm', out)).toBe(out);
    expect(out).toEqual(padded.subarray(0, width * height * 4));
  });

  it('rejects a wrongly sized out buffer', () => {
    const padded = new Uint8Array(planReadback(2, 2, 'rgba8unorm').byteLength);
    expect(() => unpackReadback(padded, 2, 2, 'rgba8unorm', new Uint8Array(15))).toThrow();
  });

  it('rejects a truncated padded buffer instead of unpacking zeros', () => {
    const plan8 = planReadback(2, 2, 'rgba8unorm');
    const short8 = new Uint8Array(plan8.byteLength - 1);
    expect(() => unpackReadback(short8, 2, 2, 'rgba8unorm')).toThrow();
    expect(() => unpackReadbackToPlanarRgb(short8, 2, 2, 'rgba8unorm')).toThrow();
    const plan16 = planReadback(2, 2, 'rgba16float');
    const short16 = new Uint8Array(plan16.byteLength - 2);
    expect(() => unpackReadback(short16, 2, 2, 'rgba16float')).toThrow();
    expect(() => unpackReadbackToPlanarRgb(short16, 2, 2, 'rgba16float')).toThrow();
  });

  it('decodes f16 readbacks through the lookup tables', () => {
    const width = 2, height = 1;
    const { bytesPerRow, byteLength } = planReadback(width, height, 'rgba16float');
    expect(bytesPerRow).toBe(256);
    const padded = new Uint8Array(byteLength);
    const view = new DataView(padded.buffer);
    for (let col = 0; col < width; col += 1) {
      const base = col * 8;
      view.setUint16(base, 0x3c00, true);
      view.setUint16(base + 2, 0x3800, true);
      view.setUint16(base + 4, 0x0000, true);
      view.setUint16(base + 6, 0x3c00, true);
    }
    expect(unpackReadback(padded, width, height, 'rgba16float')).toEqual(
      new Uint8Array([255, 128, 0, 255, 255, 128, 0, 255]),
    );
    const planar = unpackReadbackToPlanarRgb(padded, width, height, 'rgba16float');
    expect(planar.channels).toBe(3);
    expect([...planar.data]).toEqual([...new Float32Array([1, 1, 128 / 255, 128 / 255, 0, 0])]);
  });

  it('copyMappedRange copies the fast path byte-identically', () => {
    const range = new ArrayBuffer(64);
    new Uint8Array(range).forEach((_, i, a) => { a[i] = (i * 7) % 251; });
    const out = new Uint8Array(64);
    copyMappedRange(range, out);
    expect(out).toEqual(new Uint8Array(range));
  });

  it('copyMappedRange clones when view construction throws (hostile buffer)', () => {
    const range = new ArrayBuffer(32);
    new Uint8Array(range).forEach((_, i, a) => { a[i] = 255 - i; });
    const out = new Uint8Array(32);
    const hostileViewOf = () => { throw new Error('Permission denied to access property "constructor"'); };
    copyMappedRange(range, out, hostileViewOf);
    expect(out).toEqual(new Uint8Array(range));
  });

  it('copyMappedRange throws when the range is short', () => {
    expect(() => copyMappedRange(new ArrayBuffer(8), new Uint8Array(16))).toThrow();
  });
});

describe('RealEsrganFrameScheduler', () => {
  it('shouldProcess only when idle and newer than seen', () => {
    const s = new RealEsrganFrameScheduler();
    expect(s.shouldProcess(1)).toBe(true);
    s.markStarted(1);
    expect(s.shouldProcess(2)).toBe(false);
    s.markCompleted(1);
    expect(s.shouldProcess(2)).toBe(true);
    expect(s.shouldProcess(1)).toBe(false);
  });

  it('Hebel 2.4: depth 2 admits a second frame while one is in flight', () => {
    const s = new RealEsrganFrameScheduler();
    s.markStarted(1);
    expect(s.shouldProcess(2, 1)).toBe(false);
    expect(s.shouldProcess(2, 2)).toBe(true);
    s.markStarted(2);
    expect(s.shouldProcess(3, 2)).toBe(false);
    s.markCompleted(1);
    expect(s.shouldProcess(3, 2)).toBe(true);
  });

  it('counts skipped frames while in flight', () => {
    const s = new RealEsrganFrameScheduler();
    s.markStarted(1);
    s.noteSkipped(2);
    s.noteSkipped(3);
    s.noteSkipped(4);
    expect(s.skippedFrames).toBe(3);
    s.noteSkipped(2);
    expect(s.skippedFrames).toBe(3);
  });

  it('never counts started frames as skipped (depth-2 accounting)', () => {
    const s = new RealEsrganFrameScheduler();
    s.markStarted(1);
    s.markStarted(2);
    expect(s.skippedFrames).toBe(0);
    expect(s.shouldProcess(3, 2)).toBe(false);
  });

  it('newestInFlightFrame tracks unfinished work for stale-skip', () => {
    const s = new RealEsrganFrameScheduler();
    expect(s.newestInFlightFrame()).toBe(-1);
    s.markStarted(3);
    s.markStarted(7);
    expect(s.newestInFlightFrame()).toBe(7);
    s.markCompleted(7);
    expect(s.newestInFlightFrame()).toBe(3);
    s.markCompleted(3);
    expect(s.newestInFlightFrame()).toBe(-1);
  });

  it('reset clears state', () => {
    const s = new RealEsrganFrameScheduler();
    s.markStarted(1);
    s.noteSkipped(2);
    s.reset();
    expect(s.shouldProcess(1)).toBe(true);
    expect(s.skippedFrames).toBe(0);
  });
});

describe('RealEsrganFrameJobRunner', () => {
  it('serializes to latest-frame-wins and never infers refused frames', async () => {
    const scheduler = new RealEsrganFrameScheduler();
    const runner = new RealEsrganFrameJobRunner(scheduler);
    const inferred: number[] = [];
    const slowInfer = () => new Promise<string>(resolve => setTimeout(() => {
      inferred.push(1);
      resolve('1');
    }, 30));
    runner.submit({ frame: 1, capture: async () => 'c1', infer: slowInfer });
    expect(runner.submit({ frame: 2, capture: async () => 'c2', infer: async () => { inferred.push(2); return '2'; } })).toBe(false);
    expect(runner.submit({ frame: 3, capture: async () => 'c3', infer: async () => { inferred.push(3); return '3'; } })).toBe(false);
    await new Promise(r => setTimeout(r, 50));
    expect(inferred).toEqual([1]);
    expect(scheduler.skippedFrames).toBe(2);
    expect(runner.submit({ frame: 4, capture: async () => 'c4', infer: async () => { inferred.push(4); return '4'; } })).toBe(true);
    await new Promise(r => setTimeout(r, 10));
    expect(inferred).toEqual([1, 4]);
  });

  it('Hebel 2.4: depth 2 overlaps two jobs and infers both', async () => {
    const scheduler = new RealEsrganFrameScheduler();
    const runner = new RealEsrganFrameJobRunner(scheduler);
    const inferred: number[] = [];
    const slowInfer = () => new Promise<string>(resolve => setTimeout(() => {
      inferred.push(1);
      resolve('1');
    }, 30));
    const fastInfer = () => new Promise<string>(resolve => setTimeout(() => {
      inferred.push(2);
      resolve('2');
    }, 5));
    expect(runner.submit({ frame: 1, capture: async () => 'c1', infer: slowInfer }, 2)).toBe(true);
    expect(runner.submit({ frame: 2, capture: async () => 'c2', infer: fastInfer }, 2)).toBe(true);
    await new Promise(r => setTimeout(r, 50));
    expect(inferred.sort((a, b) => a - b)).toEqual([1, 2]);
    expect(scheduler.skippedFrames).toBe(0);
  });

  it('Hebel 2.4: rejected submissions are skipped, never inferred', async () => {
    const scheduler = new RealEsrganFrameScheduler();
    const runner = new RealEsrganFrameJobRunner(scheduler);
    const inferred: number[] = [];
    const slowInfer = (tag: string) => () => new Promise<string>(resolve => setTimeout(() => {
      inferred.push(Number(tag));
      resolve(tag);
    }, 30));
    expect(runner.submit({ frame: 1, capture: async () => 'c1', infer: slowInfer('1') }, 2)).toBe(true);
    expect(runner.submit({ frame: 2, capture: async () => 'c2', infer: slowInfer('2') }, 2)).toBe(true);
    expect(runner.submit({ frame: 3, capture: async () => 'c3', infer: async () => { inferred.push(3); return '3'; } }, 2)).toBe(false);
    await new Promise(r => setTimeout(r, 50));
    expect(inferred.sort((a, b) => a - b)).toEqual([1, 2]);
    expect(scheduler.skippedFrames).toBe(1);
  });

  it('claimPresentation is the monotonic watermark for out-of-band presenters', () => {
    const scheduler = new RealEsrganFrameScheduler();
    const runner = new RealEsrganFrameJobRunner(scheduler);
    expect(runner.claimPresentation(2)).toBe(true);
    expect(runner.claimPresentation(1)).toBe(false);
    expect(runner.claimPresentation(3)).toBe(true);
    expect(runner.claimPresentation(3)).toBe(false);
  });

  it('reset clears the presentation watermark', () => {
    const scheduler = new RealEsrganFrameScheduler();
    const runner = new RealEsrganFrameJobRunner(scheduler);
    expect(runner.claimPresentation(5)).toBe(true);
    runner.reset();
    expect(runner.claimPresentation(5)).toBe(true);
  });
});

describe('RealEsrganPipeline through the fake GPU port', () => {
  function makeTexture(width: number, height: number, format: GPUTextureFormat = 'rgba8unorm'): GPUTexture {
    return {
      width,
      height,
      format,
      createView: vi.fn(() => ({})),
      destroy: vi.fn(),
    } as unknown as GPUTexture;
  }

  function makeFakeDevice() {
    const buffers: Array<{ label?: string; mapAsync: ReturnType<typeof vi.fn> }> = [];
    const device = {
      createBindGroupLayout: vi.fn(() => ({})),
      createBindGroup: vi.fn(() => ({})),
      createPipelineLayout: vi.fn(() => ({})),
      createRenderPipeline: vi.fn(() => ({})),
      createComputePipeline: vi.fn(() => { throw new Error('no compute support'); }),
      createShaderModule: vi.fn(() => ({})),
      createSampler: vi.fn(() => ({})),
      createTexture: vi.fn((descriptor: GPUTextureDescriptor) => {
        const size = descriptor.size as [number, number, number];
        return makeTexture(size[0], size[1], descriptor.format as GPUTextureFormat);
      }),
      createBuffer: vi.fn((descriptor: GPUBufferDescriptor) => {
        const buffer = {
          label: descriptor.label,
          mapAsync: vi.fn(() => new Promise<never>(() => undefined)),
          getMappedRange: vi.fn(() => new ArrayBuffer(descriptor.size)),
          unmap: vi.fn(),
          destroy: vi.fn(),
        };
        buffers.push(buffer);
        return buffer;
      }),
      pushErrorScope: vi.fn(),
      popErrorScope: vi.fn(() => Promise.resolve(null)),
      queue: {
        writeTexture: vi.fn(),
        writeBuffer: vi.fn(),
        submit: vi.fn(),
        onSubmittedWorkDone: vi.fn(() => Promise.resolve()),
      },
    };
    return { device, buffers };
  }

  function makeEncoder(copy: ReturnType<typeof vi.fn> = vi.fn()): GPUCommandEncoder {
    const renderPass = {
      setPipeline: vi.fn(),
      setBindGroup: vi.fn(),
      draw: vi.fn(),
      end: vi.fn(),
    };
    return {
      beginRenderPass: vi.fn(() => renderPass),
      copyTextureToBuffer: copy,
      finish: vi.fn(),
    } as unknown as GPUCommandEncoder;
  }

  beforeEach(() => {
    vi.stubGlobal('GPUTextureUsage', {
      RENDER_ATTACHMENT: 1,
      COPY_SRC: 2,
      COPY_DST: 4,
      TEXTURE_BINDING: 8,
      STORAGE_BINDING: 16,
    });
    vi.stubGlobal('GPUBufferUsage', { COPY_DST: 1, MAP_READ: 2, STORAGE: 4, UNIFORM: 8 });
    vi.stubGlobal('GPUShaderStage', { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 });
    vi.stubGlobal('GPUMapMode', { READ: 1 });
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function buildPipeline(device: ReturnType<typeof makeFakeDevice>['device']) {
    const Ctor = createRealEsrganPipelineClass({ runner: { runFrame: vi.fn() } });
    return new Ctor({ device: device as unknown as GPUDevice, inputTexture: makeTexture(32, 32) });
  }

  it('keeps priming video without allocating or copying staging pixels when no runner is available', () => {
    const { device, buffers } = makeFakeDevice();
    const Ctor = createRealEsrganPipelineClass(null);
    const pipeline = new Ctor({ device: device as unknown as GPUDevice, inputTexture: makeTexture(32, 32) });
    const copy = vi.fn();
    const encoder = makeEncoder(copy);
    for (let i = 0; i < 2; i++) {
      pipeline.pass(encoder);
      pipeline.afterSubmit?.();
    }
    expect(encoder.beginRenderPass).toHaveBeenCalledTimes(2);
    expect(copy).not.toHaveBeenCalled();
    expect(buffers).toHaveLength(0);
    pipeline.destroy?.();
  });

  it('encodes the readback copy and primes through the fake device', () => {
    const { device } = makeFakeDevice();
    const pipeline = buildPipeline(device);
    const copy = vi.fn();
    pipeline.pass(makeEncoder(copy));
    expect(copy).toHaveBeenCalledOnce();
    expect(copy.mock.calls[0][2]).toEqual([32, 32, 1]);
    expect(device.pushErrorScope).toHaveBeenCalledOnce();
    pipeline.destroy?.();
  });

  it('releases the staging slot when the readback encode throws, then accepts the next frame', () => {
    const { device, buffers } = makeFakeDevice();
    const pipeline = buildPipeline(device);
    const throwing = vi.fn(() => { throw new Error('validation failed'); });
    expect(() => pipeline.pass(makeEncoder(throwing))).toThrow('validation failed');

    const copy = vi.fn();
    expect(() => pipeline.pass(makeEncoder(copy))).not.toThrow();
    expect(copy).toHaveBeenCalledOnce();
    expect(buffers.filter(buffer => buffer.label?.includes('staging'))).toHaveLength(1);
    pipeline.destroy?.();
  });

  it('skips a frame while inference is busy and releases its claimed slot', async () => {
    const { device } = makeFakeDevice();
    const pipeline = buildPipeline(device);
    pipeline.pass(makeEncoder());
    pipeline.afterSubmit?.();
    await vi.advanceTimersByTimeAsync(0);

    pipeline.pass(makeEncoder());
    pipeline.afterSubmit?.();
    await vi.advanceTimersByTimeAsync(0);

    expect(pipeline.getSkippedFrames?.() ?? 0).toBeGreaterThanOrEqual(1);
    pipeline.destroy?.();
  });
});
