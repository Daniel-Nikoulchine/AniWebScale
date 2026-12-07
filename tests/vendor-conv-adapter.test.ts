import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONV2D_MODULE } from '../scripts/anime4k-fused-core.mjs';
import { createAnime4KShaderDevice } from '../src/shared/wgsl-rewrite';

const CORE_STATE_KEY = Symbol.for('aniwebscale.core.v1');

interface Conv2dLike {
  pass(encoder: GPUCommandEncoder): void;
  getOutputTexture(): GPUTexture;
}

type Conv2dConstructor = new (options: {
  device: GPUDevice;
  inputTextures: GPUTexture[];
  shaderWGSL: string;
  name?: string;
}) => Conv2dLike;

function loadVendorConv2d(): Conv2dConstructor {
  const factory = new Function(`return ${CONV2D_MODULE}`)() as (
    require: unknown,
    exports: Record<string, unknown>,
  ) => void;
  const exportsObject: Record<string, unknown> = {};
  factory({}, exportsObject);
  return exportsObject.Conv2d as Conv2dConstructor;
}

function gpuTexture(width: number, height: number): GPUTexture {
  return {
    width,
    height,
    createView: () => ({} as GPUTextureView),
    destroy: vi.fn(),
  } as unknown as GPUTexture;
}

function fakeDevice(): {
  device: GPUDevice;
  shaderCodes: string[];
} {
  const shaderCodes: string[] = [];
  const device = {
    createTexture: vi.fn((descriptor: GPUTextureDescriptor) => {
      const size = descriptor.size as number[];
      return gpuTexture(size[0], size[1]);
    }),
    createShaderModule: vi.fn((descriptor: GPUShaderModuleDescriptor) => {
      shaderCodes.push(descriptor.code);
      return {} as GPUShaderModule;
    }),
    createBindGroupLayout: vi.fn(() => ({} as GPUBindGroupLayout)),
    createBindGroup: vi.fn(() => ({} as GPUBindGroup)),
    createComputePipeline: vi.fn(() => ({} as GPUComputePipeline)),
    createPipelineLayout: vi.fn(() => ({} as GPUPipelineLayout)),
  };
  return { device: device as unknown as GPUDevice, shaderCodes };
}

function fakeEncoder(dispatches: number[][]): GPUCommandEncoder {
  return {
    beginComputePass: () => ({
      setPipeline: vi.fn(),
      setBindGroup: vi.fn(),
      dispatchWorkgroups: (x: number, y: number) => dispatches.push([x, y]),
      end: vi.fn(),
    }),
  } as unknown as GPUCommandEncoder;
}

function convKernel(outputName: string, name: string, matrix: string): string {
  return `// Layer: test
// Name: ${name}
// Output: ${outputName}
@group(0) @binding(0) var in0: texture_2d<f32>;
@group(0) @binding(1) var ${outputName}: texture_storage_2d<rgba16float, write>;
fn max4(vector: vec4f, value: f32) -> vec4f {
  return max(vector, vec4f(value));
}
fn go_0(pos: vec2u, x_off: i32, y_off: i32) -> vec4f {
  return max4(textureLoad(in0, vec2i(i32(pos.x) + x_off, i32(pos.y) + y_off), 0), 0.0);
}
@compute
@workgroup_size(8, 8)
fn computeMain(@builtin(global_invocation_id) pixel: vec3u) {
  var result: vec4f = vec4f(0.0);
  result += mat4x4<f32>(${matrix}) * go_0(pixel.xy, 0, 0);
  textureStore(${outputName}, pixel.xy, result);
}
`;
}

describe('vendor Conv2d adopts the shared shader policy', () => {
  beforeEach(() => {
    vi.stubGlobal('GPUTextureUsage', { TEXTURE_BINDING: 1, STORAGE_BINDING: 2, COPY_SRC: 4 });
    vi.stubGlobal('GPUShaderStage', { COMPUTE: 1, FRAGMENT: 2 });
  });

  afterEach(() => {
    delete (globalThis as unknown as Record<symbol, unknown>)[CORE_STATE_KEY];
    vi.unstubAllGlobals();
  });

  function buildDevicePair(): {
    Conv2d: Conv2dConstructor;
    source: GPUTexture;
    device: GPUDevice;
    shaderCodes: string[];
    dispatches: number[][];
  } {
    const Conv2d = loadVendorConv2d();
    const { device, shaderCodes } = fakeDevice();
    createAnime4KShaderDevice(device);
    return {
      Conv2d,
      source: gpuTexture(64, 36),
      device,
      shaderCodes,
      dispatches: [],
    };
  }

  it('fuses a three-kernel conv group into one dispatch', () => {
    const { Conv2d, source, device, shaderCodes, dispatches } = buildDevicePair();
    const encoder = fakeEncoder(dispatches);
    const kernels = [
      convKernel('conv2d_1_tf', 'conv2dtf', '1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1'),
      convKernel('conv2d_1_tf1', 'conv2dtf1', '0.5, 0, 0, 0, 0, 0.5, 0, 0, 0, 0, 0.5, 0, 0, 0, 0, 0.5'),
      convKernel('conv2d_1_tf2', 'conv2dtf2', '0.25, 0, 0, 0, 0, 0.25, 0, 0, 0, 0, 0.25, 0, 0, 0, 0, 0.25'),
    ];
    const pipelines = kernels.map((shader, index) => new Conv2d({
      device,
      inputTextures: [source],
      shaderWGSL: shader,
      name: `conv_${index}`,
    }));

    pipelines.forEach(pipeline => pipeline.pass(encoder));

    expect(shaderCodes).toHaveLength(1);
    expect(shaderCodes[0]).toContain('out_0');
    expect(shaderCodes[0]).toContain('out_2');
    expect(dispatches).toHaveLength(1);
  });

  it('keeps separate dispatches when no shader policy is installed', () => {
    const Conv2d = loadVendorConv2d();
    const { device, shaderCodes } = fakeDevice();
    const dispatches: number[][] = [];
    const encoder = fakeEncoder(dispatches);
    const source = gpuTexture(64, 36);
    const pipelines = ['conv2dtf', 'conv2dtf1'].map((name, index) => new Conv2d({
      device,
      inputTextures: [source],
      shaderWGSL: convKernel(`out_${index}`, name, '1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1'),
      name: `plain_${index}`,
    }));

    pipelines.forEach(pipeline => pipeline.pass(encoder));

    expect(dispatches).toHaveLength(2);
    expect(shaderCodes).toHaveLength(2);
  });
});
