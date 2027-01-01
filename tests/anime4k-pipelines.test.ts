import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGeneratedPipelineClass } from '../src/shared/anime4k-pipelines';
import { CNN_SOFT_UL_OUTPUT } from '../src/shared/generated-soft-output';
import type { GeneratedKernelSet } from '../src/core/pipeline-types';

function gpuTexture(width: number, height: number): GPUTexture {
  return {
    width,
    height,
    createView: () => ({} as GPUTextureView),
    destroy: vi.fn(),
  } as unknown as GPUTexture;
}

function convKernel(outputName: string, name: string): string {
  return `// Name: ${name}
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
  result += mat4x4<f32>(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1) * go_0(pixel.xy, 0, 0);
  textureStore(${outputName}, pixel.xy, result);
}
`;
}

function kernelSet(groups: number, kernelsPerGroup: 1 | 3, finalKernels: 1 | 3): GeneratedKernelSet {
  const kernels: Record<string, string> = {};
  for (let layer = 0; layer < groups; layer += 1) {
    const prefix = layer === 0 ? 'conv2dtf' : `conv2d${layer}tf`;
    [prefix, `${prefix}1`, `${prefix}2`].slice(0, kernelsPerGroup)
      .forEach((key, index) => { kernels[key] = convKernel(`out_${layer}_${index}`, key); });
  }
  ['conv2dlasttf', 'conv2dlasttf1', 'conv2dlasttf2'].slice(0, finalKernels)
    .forEach((key, index) => { kernels[key] = convKernel(`last_${index}`, key); });
  return kernels;
}

function fakeDevice(): {
  device: GPUDevice;
  dispatches: number;
  renders: number;
  shaderCodes: string[];
  labels: string[];
} {
  const state = { dispatches: 0, renders: 0, shaderCodes: [] as string[], labels: [] as string[] };
  const device = {
    createTexture: vi.fn((descriptor: GPUTextureDescriptor) => {
      const size = descriptor.size as number[];
      state.labels.push(descriptor.label ?? '');
      return gpuTexture(size[0], size[1]);
    }),
    createShaderModule: vi.fn((descriptor: GPUShaderModuleDescriptor) => {
      expect(typeof descriptor.code).toBe('string');
      expect(descriptor.code.length).toBeGreaterThan(0);
      state.shaderCodes.push(descriptor.code);
      return {} as GPUShaderModule;
    }),
    createBindGroupLayout: vi.fn(() => ({} as GPUBindGroupLayout)),
    createBindGroup: vi.fn(() => ({} as GPUBindGroup)),
    createComputePipeline: vi.fn(() => ({} as GPUComputePipeline)),
    createRenderPipeline: vi.fn(() => ({} as GPURenderPipeline)),
    createPipelineLayout: vi.fn(() => ({} as GPUPipelineLayout)),
    createSampler: vi.fn(() => ({} as GPUSampler)),
  };
  return {
    device: device as unknown as GPUDevice,
    get dispatches() { return state.dispatches; },
    get renders() { return state.renders; },
    get shaderCodes() { return state.shaderCodes; },
    get labels() { return state.labels; },
  };
}

function encoder(counts: { dispatches: number; renders: number }): GPUCommandEncoder {
  return {
    beginComputePass: () => ({
      setPipeline: vi.fn(),
      setBindGroup: vi.fn(),
      dispatchWorkgroups: () => { counts.dispatches += 1; },
      end: vi.fn(),
    }),
    beginRenderPass: () => {
      counts.renders += 1;
      return {
        setPipeline: vi.fn(),
        setBindGroup: vi.fn(),
        draw: vi.fn(),
        end: vi.fn(),
      };
    },
  } as unknown as GPUCommandEncoder;
}

describe('generated network topologies', () => {
  beforeEach(() => {
    vi.stubGlobal('GPUTextureUsage', {
      TEXTURE_BINDING: 1,
      STORAGE_BINDING: 2,
      RENDER_ATTACHMENT: 4,
      COPY_SRC: 8,
    });
    vi.stubGlobal('GPUShaderStage', { COMPUTE: 1, FRAGMENT: 2 });
  });

  afterEach(() => vi.unstubAllGlobals());

  function build(className: 'CNNSoftUL' | 'DenoiseCNNx2M' | 'DenoiseCNNx2UL', kernels: GeneratedKernelSet) {
    const fake = fakeDevice();
    const Constructor = createGeneratedPipelineClass(
      className, kernels, className === 'CNNSoftUL' ? CNN_SOFT_UL_OUTPUT : undefined,
    );
    const pipeline = new Constructor({ device: fake.device, inputTexture: gpuTexture(64, 36) });
    const counts = { dispatches: 0, renders: 0 };
    pipeline.pass(encoder(counts));
    return { ...fake, counts, pipeline, fake };
  }

  it('assembles the soft UL network as eight fused conv groups plus a folded soft output', () => {
    const { counts, fake, pipeline } = build('CNNSoftUL', kernelSet(8, 3, 1));

    expect(counts).toEqual({ dispatches: 9, renders: 0 });
    expect(fake.shaderCodes).toHaveLength(9);
    expect(fake.labels).toContain('soft_ul_conv_0_0');
    expect(fake.labels).toContain('soft_ul_conv_7_2');
    expect(pipeline.getOutputTexture()).toEqual(expect.objectContaining({ width: 64, height: 36 }));
  });

  it('assembles the denoise M network as single convs plus a folded depth tail', () => {
    const { counts, fake } = build('DenoiseCNNx2M', kernelSet(7, 1, 1));

    expect(counts).toEqual({ dispatches: 8, renders: 0 });
    expect(fake.shaderCodes).toHaveLength(8);
    expect(fake.labels).toContain('denoise_m_conv_0: conv2d_texture');
  });

  it('assembles the denoise UL network as fused groups with a folded depth tail', () => {
    const { counts, fake } = build('DenoiseCNNx2UL', kernelSet(7, 3, 3));

    expect(counts).toEqual({ dispatches: 8, renders: 0 });
    expect(fake.shaderCodes).toHaveLength(8);
    expect(fake.labels).toContain('denoise_ul_conv_6_0');
  });

  it('builds every network from the same assembler', () => {
    const soft = build('CNNSoftUL', kernelSet(8, 3, 1));
    const denoise = build('DenoiseCNNx2M', kernelSet(7, 1, 1));

    expect(soft.fake.labels).not.toEqual(denoise.fake.labels);
    expect(soft.counts.renders).toBe(0);
    expect(denoise.counts.renders).toBe(0);
  });
});
