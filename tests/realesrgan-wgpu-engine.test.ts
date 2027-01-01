import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RealEsrganWgpuEngine } from '../src/core/realesrgan-wgpu-engine';
import {
  WGSL_SR_LAYERS,
  WGSL_SR_PARAM_F32_COUNT,
  WGSL_SR_WEIGHT_F16_COUNT,
} from '../src/shared/generated-wgsl-sr';

interface FakeBuffer {
  size: number;
  usage: number;
  destroy: ReturnType<typeof vi.fn>;
  mapAsync: ReturnType<typeof vi.fn>;
  getMappedRange: ReturnType<typeof vi.fn>;
  unmap: ReturnType<typeof vi.fn>;
}

function makeWeightsBuffer(): ArrayBuffer {
  const buffer = new ArrayBuffer(12 + WGSL_SR_WEIGHT_F16_COUNT * 2 + WGSL_SR_PARAM_F32_COUNT * 4);
  const view = new DataView(buffer);
  view.setUint32(4, WGSL_SR_WEIGHT_F16_COUNT, true);
  view.setUint32(8, WGSL_SR_PARAM_F32_COUNT, true);
  new Uint8Array(buffer, 0, 4).set(new TextEncoder().encode('WGSR'));
  return buffer;
}

function makeFakeDevice(options: { architecture?: string; half: boolean; stagingBytes?: Uint8Array }) {
  const buffers: FakeBuffer[] = [];
  const dispatches: Array<[number, number, number]> = [];
  const pass = {
    setPipeline: vi.fn(),
    setBindGroup: vi.fn(),
    dispatchWorkgroups: vi.fn((x: number, y: number, z = 1) => { dispatches.push([x, y, z]); }),
    end: vi.fn(),
  };
  const encoder = {
    beginComputePass: vi.fn(() => pass),
    beginRenderPass: vi.fn(() => ({ setPipeline: vi.fn(), setBindGroup: vi.fn(), draw: vi.fn(), end: vi.fn() })),
    copyBufferToBuffer: vi.fn(),
    finish: vi.fn(() => ({})),
  };
  const device = {
    adapterInfo: { architecture: options.architecture },
    features: { has: (name: string) => options.half && name === 'shader-f16' },
    createBuffer: vi.fn((descriptor: { size: number; usage: number }) => {
      const stagingData = descriptor.usage & 2 ? (options.stagingBytes ?? new Uint8Array(descriptor.size)) : null;
      const buffer: FakeBuffer = {
        size: descriptor.size,
        usage: descriptor.usage,
        destroy: vi.fn(),
        mapAsync: vi.fn(async () => undefined),
        getMappedRange: vi.fn(() => stagingData!.buffer.slice(
          stagingData!.byteOffset,
          stagingData!.byteOffset + stagingData!.byteLength,
        )),
        unmap: vi.fn(),
      };
      buffers.push(buffer);
      return buffer;
    }),
    createShaderModule: vi.fn(() => ({})),
    createBindGroupLayout: vi.fn(() => ({})),
    createPipelineLayout: vi.fn(() => ({})),
    createComputePipelineAsync: vi.fn(async () => ({ getBindGroupLayout: vi.fn(() => ({})) })),
    createBindGroup: vi.fn(() => ({})),
    createCommandEncoder: vi.fn(() => encoder),
    queue: {
      writeBuffer: vi.fn(),
      submit: vi.fn(),
      onSubmittedWorkDone: vi.fn(async () => undefined),
    },
  };
  return { device: device as unknown as GPUDevice, buffers, dispatches, pass, encoder };
}

describe('RealEsrganWgpuEngine', () => {
  beforeEach(() => {
    vi.stubGlobal('GPUBufferUsage', { COPY_SRC: 1, COPY_DST: 2, MAP_READ: 4, STORAGE: 8, UNIFORM: 16 });
    vi.stubGlobal('GPUShaderStage', { COMPUTE: 4 });
    vi.stubGlobal('GPUMapMode', { READ: 1 });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('rejects weights with a bad magic header', async () => {
    const { device } = makeFakeDevice({ half: true });
    const bad = makeWeightsBuffer();
    new Uint8Array(bad, 0, 4).set(new TextEncoder().encode('XXXX'));
    await expect(RealEsrganWgpuEngine.create(device, bad)).resolves.toBeNull();
  });

  it('rejects weights whose counts disagree with the generated metadata', async () => {
    const { device } = makeFakeDevice({ half: true });
    const bad = makeWeightsBuffer();
    new DataView(bad).setUint32(4, 1, true);
    await expect(RealEsrganWgpuEngine.create(device, bad)).resolves.toBeNull();
  });

  it('uploads one f16 weight buffer per layer when shader-f16 is available', async () => {
    const { device, buffers } = makeFakeDevice({ half: true });
    const engine = await RealEsrganWgpuEngine.create(device, makeWeightsBuffer());
    expect(engine).not.toBeNull();
    const layer1 = WGSL_SR_LAYERS[1]!;
    const layer1Count = WGSL_SR_LAYERS[2]!.weightOffset - layer1.weightOffset;
    expect(buffers.some(buffer => buffer.size === layer1Count * 2)).toBe(true);
    engine!.destroy();
  });

  it('decodes weights to f32 buffers without shader-f16', async () => {
    const { device, buffers } = makeFakeDevice({ half: false });
    const engine = await RealEsrganWgpuEngine.create(device, makeWeightsBuffer());
    expect(engine).not.toBeNull();
    const layer1 = WGSL_SR_LAYERS[1]!;
    const layer1Count = WGSL_SR_LAYERS[2]!.weightOffset - layer1.weightOffset;
    expect(buffers.some(buffer => buffer.size === layer1Count * 4)).toBe(true);
    engine!.destroy();
  });

  it('runs a frame through conversion, all layers, and the final stage', async () => {
    const width = 64;
    const height = 36;
    const stagingBytes = new Uint8Array(64 * width * height);
    for (let i = 0; i < stagingBytes.length; i++) stagingBytes[i] = i % 251;
    const { device, dispatches } = makeFakeDevice({ half: true, stagingBytes });
    const engine = await RealEsrganWgpuEngine.create(device, makeWeightsBuffer());
    expect(engine).not.toBeNull();
    const planar = new Float32Array(3 * width * height).fill(0.5);
    const result = await engine!.runPlanar(planar, width, height);
    expect(result.width).toBe(width * 4);
    expect(result.height).toBe(height * 4);
    expect(result.data).toEqual(stagingBytes);
    expect(dispatches).toHaveLength(WGSL_SR_LAYERS.length + 2);
    engine!.destroy();
  });

  it('signals submission after enqueueing and keeps the texture promise pending until GPU completion', async () => {
    const { device } = makeFakeDevice({ half: true });
    const engine = await RealEsrganWgpuEngine.create(device, makeWeightsBuffer());
    const output = { width: 128, height: 128, createView: () => ({}) } as unknown as GPUTexture;
    const crop = { x: 0, y: 0, width: 32, height: 32 };
    let finish!: () => void;
    const gpu = new Promise<undefined>(resolve => { finish = () => resolve(undefined); });
    vi.mocked(device.queue.onSubmittedWorkDone).mockReturnValueOnce(gpu);
    const submitted = vi.fn();
    const completed = vi.fn();
    const result = engine!.runTexture({} as GPUBuffer, output, crop, crop, submitted).then(completed);
    await vi.waitFor(() => expect(submitted).toHaveBeenCalledOnce());
    expect(device.queue.submit).toHaveBeenCalledBefore(submitted);
    expect(completed).not.toHaveBeenCalled();
    finish();
    await result;
    expect(completed).toHaveBeenCalledOnce();
    engine!.destroy();
  });

  it('submits the next texture before the preceding GPU fence resolves', async () => {
    const { device } = makeFakeDevice({ half: true });
    const engine = await RealEsrganWgpuEngine.create(device, makeWeightsBuffer());
    const output = { width: 128, height: 128, createView: () => ({}) } as unknown as GPUTexture;
    const pixels = {} as GPUBuffer;
    const crop = { x: 0, y: 0, width: 32, height: 32 };
    let finish!: () => void;
    const gpu = new Promise<undefined>(resolve => { finish = () => resolve(undefined); });
    vi.mocked(device.queue.onSubmittedWorkDone).mockReturnValue(gpu);
    const submitted = vi.fn();
    const completed = vi.fn();
    const frames = [1, 2].map(() => engine!.runTexture(pixels, output, crop, crop, submitted).then(completed));
    await vi.waitFor(() => expect(submitted).toHaveBeenCalledTimes(2));
    expect(completed).not.toHaveBeenCalled();
    finish();
    await Promise.all(frames);
    expect(completed).toHaveBeenCalledTimes(2);
    engine!.destroy();
  });

  it('reuses allocated features across alternating RGB history buffers', async () => {
    const { device } = makeFakeDevice({ half: true });
    const engine = await RealEsrganWgpuEngine.create(device, makeWeightsBuffer());
    const output = { width: 128, height: 128, createView: () => ({}) } as unknown as GPUTexture;
    const crop = { x: 0, y: 0, width: 32, height: 32 };
    const first = {} as GPUBuffer;
    const second = {} as GPUBuffer;
    await engine!.runTexture(first, output, crop, crop);
    vi.mocked(device.createBuffer).mockClear();
    await engine!.runTexture(second, output, crop, crop);
    await engine!.runTexture(first, output, crop, crop);
    expect(device.createBuffer).not.toHaveBeenCalled();
    engine!.destroy();
  });

  it('reuses the previous size config when letterbox crops alternate', async () => {
    const { device } = makeFakeDevice({ half: true });
    const engine = await RealEsrganWgpuEngine.create(device, makeWeightsBuffer());
    const output = { width: 256, height: 256, createView: () => ({}) } as unknown as GPUTexture;
    const pixels = {} as GPUBuffer;
    const cropA = { x: 0, y: 0, width: 32, height: 32 };
    const cropB = { x: 0, y: 0, width: 40, height: 40 };
    await engine!.runTexture(pixels, output, cropA, cropA);
    await engine!.runTexture(pixels, output, cropB, cropB);
    vi.mocked(device.createBuffer).mockClear();
    await engine!.runTexture(pixels, output, cropA, cropA);
    expect(device.createBuffer).not.toHaveBeenCalled();
    engine!.destroy();
  });

  it('clears letterbox bars again after another region was rendered in between', async () => {
    const { device, encoder } = makeFakeDevice({ half: true });
    const engine = await RealEsrganWgpuEngine.create(device, makeWeightsBuffer());
    const output = { width: 256, height: 256, createView: () => ({}) } as unknown as GPUTexture;
    const pixels = {} as GPUBuffer;
    const letterbox = { x: 0, y: 8, width: 64, height: 48 };
    const full = { x: 0, y: 0, width: 64, height: 64 };
    const taller = { x: 0, y: 4, width: 64, height: 56 };
    const patch = { x: 4, y: 12, width: 8, height: 8 };
    await engine!.runTexture(pixels, output, letterbox, letterbox);
    await engine!.runTexture(pixels, output, letterbox, letterbox);
    expect(encoder.beginRenderPass).toHaveBeenCalledTimes(1);
    await engine!.runTexture(pixels, output, full, full);
    await engine!.runTexture(pixels, output, letterbox, letterbox);
    expect(encoder.beginRenderPass).toHaveBeenCalledTimes(2);
    await engine!.runTexture(pixels, output, taller, patch);
    await engine!.runTexture(pixels, output, letterbox, letterbox);
    expect(encoder.beginRenderPass).toHaveBeenCalledTimes(3);
    engine!.destroy();
  });

  it('writes changed areas directly to the texture and leaves external resources owned by the pipeline', async () => {
    const { device, encoder, dispatches } = makeFakeDevice({ half: true });
    const engine = await RealEsrganWgpuEngine.create(device, makeWeightsBuffer());
    const pixels = { destroy: vi.fn() } as unknown as GPUBuffer;
    const output = { width: 3412, height: 1920, createView: () => ({}), destroy: vi.fn() } as unknown as GPUTexture;
    const crop = { x: 0, y: 0, width: 853, height: 480 };
    await engine!.runTexture(pixels, output, crop, crop);
    const full = dispatches.splice(0);
    await engine!.runTexture(pixels, output, crop, { x: 426, y: 240, width: 1, height: 1 });
    const groups = (work: typeof dispatches) => work.reduce((total, [x, y, z]) => total + x * y * z, 0);
    expect(groups(dispatches)).toBeLessThan(groups(full) / 10);
    expect(encoder.copyBufferToBuffer).not.toHaveBeenCalled();
    engine!.destroy();
    expect(pixels.destroy).not.toHaveBeenCalled();
    expect(output.destroy).not.toHaveBeenCalled();
  });

  it('limits Winograd work to large patches and uses direct convolution for smaller changes', async () => {
    const { device, dispatches, buffers } = makeFakeDevice({ half: true, architecture: 'rdna-2' });
    const engine = await RealEsrganWgpuEngine.create(device, makeWeightsBuffer());
    const pixels = {} as GPUBuffer;
    const output = { width: 2560, height: 1920, createView: () => ({}) } as unknown as GPUTexture;
    const crop = { x: 0, y: 0, width: 640, height: 480 };
    await engine!.runTexture(pixels, output, crop, crop);
    const full = dispatches.splice(0);
    expect(full.at(-2)).toEqual([30, 240, 1]);
    expect(full.filter(([x, y, z]) => x === 40 && y === 240 && z === 1)).toHaveLength(16);
    await engine!.runTexture(pixels, output, crop, { ...crop, x: 80, width: 480 });
    expect(dispatches.splice(0)).toEqual(full);
    await engine!.runTexture(pixels, output, crop, { x: 191, y: 111, width: 256, height: 256 });
    const patch = dispatches.splice(0);
    expect(patch.at(-2)).toEqual([18, 163, 1]);
    expect(patch.slice(1).filter(([x, , z]) => x % 8 === 0 && z === 1)).toHaveLength(16);
    expect(patch.at(-1)).toEqual([21, 326, 1]);
    await engine!.runTexture(pixels, output, crop, { x: 191, y: 111, width: 255, height: 256 });
    expect(dispatches.splice(0).slice(1).some(([x, , z]) => x % 8 === 0 && z === 1)).toBe(false);
    await engine!.runTexture(pixels, output, crop, crop);
    expect(dispatches.splice(0)).toEqual(full);
    for (const [width, height] of [[853, 480], [640, 479], [853, 479]] as const) {
      const odd = { ...crop, width, height };
      await engine!.runTexture(pixels, { ...output, width: width * 4, height: height * 4 } as GPUTexture, odd, odd);
      const spatialX = Math.ceil(width / 128);
      const spatialY = Math.ceil(height / 2);
      expect(dispatches.at(-2)).toEqual([spatialX * 6, spatialY, 1]);
      expect(dispatches.splice(0).filter(([x, y, z]) =>
        x === spatialX * 8 && y === spatialY && z === 1)).toHaveLength(16);
    }
    engine!.destroy();
    expect(buffers.every(buffer => buffer.destroy.mock.calls.length === 1)).toBe(true);
  });

  it('keeps the zero border inside the feature buffer budget and falls back at the limit', async () => {
    const { device, dispatches, buffers } = makeFakeDevice({ half: true, architecture: 'rdna-2' });
    const engine = await RealEsrganWgpuEngine.create(device, makeWeightsBuffer());
    for (const width of [1021, 1024]) {
      const crop = { x: 0, y: 0, width, height: width };
      const output = { width: width * 4, height: width * 4, createView: () => ({}) } as unknown as GPUTexture;
      const start = buffers.length;
      await engine!.runTexture({} as GPUBuffer, output, crop, crop);
      expect(Math.max(...buffers.slice(start).map(buffer => buffer.size))).toBe(128 * 1024 * 1024);
      expect(dispatches.splice(0).some(([x, y, z]) =>
        z === 1 && x === Math.ceil(width / 128) * 8 && y === Math.ceil(width / 2))).toBe(width === 1021);
    }
    engine!.destroy();
  });

  it('keeps even tiles accelerated if the edge shader fails to compile', async () => {
    const { device, dispatches } = makeFakeDevice({ half: true, architecture: 'rdna-2' });
    const compile = device.createComputePipelineAsync;
    device.createComputePipelineAsync = descriptor => descriptor.label === 'wgpu-sr Winograd edges'
      ? Promise.reject(new Error('Unsupported shader')) : compile(descriptor);
    const engine = await RealEsrganWgpuEngine.create(device, makeWeightsBuffer());
    for (const width of [853, 640]) {
      const crop = { x: 0, y: 0, width, height: 480 };
      const output = { width: width * 4, height: 1920, createView: () => ({}) } as unknown as GPUTexture;
      await engine!.runTexture({} as GPUBuffer, output, crop, crop);
      const passes = dispatches.splice(0);
      expect(passes.length).toBeGreaterThan(16);
      expect(passes.some(([x, y, z]) =>
        z === 1 && x === Math.ceil(width / 128) * 8 && y === Math.ceil(480 / 2))).toBe(width === 640);
    }
    engine!.destroy();
  });

  it('keeps the hidden layers accelerated if the output shader fails to compile', async () => {
    const { device, dispatches } = makeFakeDevice({ half: true, architecture: 'rdna-2' });
    const compile = device.createComputePipelineAsync;
    device.createComputePipelineAsync = descriptor => descriptor.label === 'wgpu-sr Winograd output'
      ? Promise.reject(new Error('Unsupported shader')) : compile(descriptor);
    const engine = await RealEsrganWgpuEngine.create(device, makeWeightsBuffer());
    for (const width of [853, 640]) {
      const crop = { x: 0, y: 0, width, height: 480 };
      const output = { width: width * 4, height: 1920, createView: () => ({}) } as unknown as GPUTexture;
      await engine!.runTexture({} as GPUBuffer, output, crop, crop);
      const passes = dispatches.splice(0);
      expect(passes.length).toBeGreaterThan(16);
      const spatialX = Math.ceil(width / 128);
      const spatialY = Math.ceil(480 / 2);
      expect(passes.filter(([x, y, z]) => x === spatialX * 8 && y === spatialY && z === 1)).toHaveLength(16);
      expect(passes.at(-2)?.[2]).toBe(2);
    }
    engine!.destroy();
  });

  it('fits fp32 feature planes and the 4x output within the device limits', async () => {
    const { device, dispatches } = makeFakeDevice({ half: false });
    Object.assign(device, { limits: { maxStorageBufferBindingSize: 128 * 1024 * 1024, maxTextureDimension2D: 4096 } });
    const engine = await RealEsrganWgpuEngine.create(device, makeWeightsBuffer());
    expect(engine!.maxInputPixels).toBe(524_288);
    expect(engine!.maxInputDim).toBe(1024);
    await expect(engine!.runPlanar(new Float32Array(0), 1024, 513)).rejects.toThrow('exceeds engine limits');
    await expect(engine!.runPlanar(new Float32Array(0), 1025, 1)).rejects.toThrow('exceeds engine limits');
    expect(dispatches).toHaveLength(0);
    engine!.destroy();
  });

  it('rejects frames beyond the engine pixel limit before dispatching', async () => {
    const { device, dispatches } = makeFakeDevice({ half: true });
    const engine = await RealEsrganWgpuEngine.create(device, makeWeightsBuffer());
    expect(engine).not.toBeNull();
    await expect(engine!.runPlanar(new Float32Array(3 * 2048 * 1024), 2048, 1024))
      .rejects.toThrow('exceeds engine limits');
    expect(dispatches).toHaveLength(0);
    engine!.destroy();
  });

  it('destroys weight buffers on destroy', async () => {
    const { device, buffers } = makeFakeDevice({ half: true });
    const engine = await RealEsrganWgpuEngine.create(device, makeWeightsBuffer());
    expect(engine).not.toBeNull();
    const created = [...buffers];
    engine!.destroy();
    for (const buffer of created) expect(buffer.destroy).toHaveBeenCalled();
  });
});
