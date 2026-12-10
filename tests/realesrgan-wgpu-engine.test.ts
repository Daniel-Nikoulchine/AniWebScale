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

function makeFakeDevice(options: { half: boolean; stagingBytes?: Uint8Array }) {
  const buffers: FakeBuffer[] = [];
  const dispatches: Array<[number, number]> = [];
  const pass = {
    setPipeline: vi.fn(),
    setBindGroup: vi.fn(),
    dispatchWorkgroups: vi.fn((x: number, y: number) => { dispatches.push([x, y]); }),
    end: vi.fn(),
  };
  const encoder = {
    beginComputePass: vi.fn(() => pass),
    copyBufferToBuffer: vi.fn(),
    finish: vi.fn(() => ({})),
  };
  const device = {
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
    const width = 640;
    const height = 360;
    const stagingBytes = new Uint8Array(64 * width * height);
    for (let i = 0; i < stagingBytes.length; i++) stagingBytes[i] = i % 251;
    const { device, dispatches } = makeFakeDevice({ half: true, stagingBytes });
    const engine = await RealEsrganWgpuEngine.create(device, makeWeightsBuffer());
    expect(engine).not.toBeNull();
    const rgba = new Uint8Array(4 * width * height).fill(128);
    const result = await engine!.runRgba(rgba, width, height);
    expect(result.width).toBe(width * 4);
    expect(result.height).toBe(height * 4);
    expect(result.data).toEqual(stagingBytes);
    expect(dispatches).toHaveLength(WGSL_SR_LAYERS.length + 2);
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
