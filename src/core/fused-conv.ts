import type { Anime4KPipeline } from './pipeline-types';
import { Anime4KComputePipeline, anime4kDeviceHasShaderF16, dispatchAnime4KCompute, fuseConvShaders } from '../shared/wgsl-rewrite';

function createFusedComputePipeline(options: {
  device: GPUDevice;
  name: string;
  code: string;
  layoutEntries: GPUBindGroupLayoutEntry[];
  bindEntries: GPUBindGroupEntry[];
}): { pipeline: Anime4KComputePipeline; bindGroup: GPUBindGroup } {
  const module = options.device.createShaderModule({ label: `${options.name} module`, code: options.code });
  const layout = options.device.createBindGroupLayout({ label: `${options.name} layout`, entries: options.layoutEntries });
  const bindGroup = options.device.createBindGroup({
    label: `${options.name} bind group`,
    layout,
    entries: options.bindEntries,
  });
  const pipeline = new Anime4KComputePipeline(options.device, {
    label: `${options.name} pipeline`,
    layout: options.device.createPipelineLayout({ bindGroupLayouts: [layout] }),
    compute: { module, entryPoint: 'computeMain' },
  });
  return { pipeline, bindGroup };
}

abstract class FusedConvPipelineBase implements Anime4KPipeline {
  protected constructor(
    private readonly pipeline: Anime4KComputePipeline,
    private readonly bindGroup: GPUBindGroup,
    private readonly width: number,
    private readonly height: number,
  ) {}

  prepare(): Promise<void> {
    return this.pipeline.prepare();
  }

  pass(encoder: GPUCommandEncoder): void {
    dispatchAnime4KCompute(encoder, this.pipeline.get(), this.bindGroup, this.width, this.height);
  }

  abstract getOutputTexture(): GPUTexture;

  abstract destroy(): void;
}

export class FusedConv2d extends FusedConvPipelineBase {
  readonly outputTextures: GPUTexture[];

  constructor(options: {
    device: GPUDevice;
    inputTextures: GPUTexture[];
    shaders: string[];
    name?: string;
  }) {
    const fused = fuseConvShaders(options.shaders, {
      halfMat: anime4kDeviceHasShaderF16(options.device),
      architecture: options.device.adapterInfo?.architecture,
    });
    if (!fused) throw new Error('FusedConv2d: shaders cannot be fused');
    const name = options.name ?? 'fused conv2d';
    const inputTextures = [...options.inputTextures];
    const width = inputTextures[0]!.width;
    const height = inputTextures[0]!.height;
    const outputTextures = options.shaders.map((_, i) => options.device.createTexture({
      label: `${name}_${i}`,
      size: [width, height, 1],
      format: 'rgba16float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
    }));
    const entries: GPUBindGroupLayoutEntry[] = [];
    inputTextures.forEach((_, i) => {
      entries.push({ binding: i, visibility: GPUShaderStage.COMPUTE, texture: {} });
    });
    outputTextures.forEach((_, i) => {
      entries.push({
        binding: inputTextures.length + i,
        visibility: GPUShaderStage.COMPUTE,
        storageTexture: { access: 'write-only', format: 'rgba16float' },
      });
    });
    const bindEntries: GPUBindGroupEntry[] = inputTextures.map((texture, i) => ({
      binding: i,
      resource: texture.createView(),
    }));
    outputTextures.forEach((texture, i) => {
      bindEntries.push({ binding: inputTextures.length + i, resource: texture.createView() });
    });
    const { pipeline, bindGroup } = createFusedComputePipeline({
      device: options.device,
      name,
      code: fused,
      layoutEntries: entries,
      bindEntries,
    });
    super(pipeline, bindGroup, width, height);
    this.outputTextures = outputTextures;
  }

  getOutputTexture(): GPUTexture {
    return this.outputTextures[this.outputTextures.length - 1]!;
  }

  destroy(): void {
    for (const texture of this.outputTextures) texture.destroy();
  }
}

export class FusedFinalDepthConv2d extends FusedConvPipelineBase {
  readonly outputTexture: GPUTexture;

  constructor(options: {
    device: GPUDevice;
    inputTextures: GPUTexture[];
    originTexture: GPUTexture;
    shaderWGSL: string;
    name?: string;
  }) {
    const name = options.name ?? 'fused final depth conv2d';
    const inputTextures = [...options.inputTextures];
    const width = inputTextures[0]!.width;
    const height = inputTextures[0]!.height;
    const outputTexture = options.device.createTexture({
      label: `${name}_depth_texture`,
      size: [width * 2, height * 2, 1],
      format: 'rgba16float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
    });
    const sampler = options.device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
    const entries: GPUBindGroupLayoutEntry[] = [];
    inputTextures.forEach((_, i) => {
      entries.push({ binding: i, visibility: GPUShaderStage.COMPUTE, texture: {} });
    });
    entries.push({ binding: inputTextures.length, visibility: GPUShaderStage.COMPUTE, sampler: {} });
    entries.push({ binding: inputTextures.length + 1, visibility: GPUShaderStage.COMPUTE, texture: {} });
    entries.push({
      binding: inputTextures.length + 2,
      visibility: GPUShaderStage.COMPUTE,
      storageTexture: { access: 'write-only', format: 'rgba16float' },
    });
    const bindEntries: GPUBindGroupEntry[] = inputTextures.map((texture, i) => ({
      binding: i,
      resource: texture.createView(),
    }));
    bindEntries.push({ binding: inputTextures.length, resource: sampler });
    bindEntries.push({ binding: inputTextures.length + 1, resource: options.originTexture.createView() });
    bindEntries.push({ binding: inputTextures.length + 2, resource: outputTexture.createView() });
    const { pipeline, bindGroup } = createFusedComputePipeline({
      device: options.device,
      name,
      code: options.shaderWGSL,
      layoutEntries: entries,
      bindEntries,
    });
    super(pipeline, bindGroup, width, height);
    this.outputTexture = outputTexture;
  }

  getOutputTexture(): GPUTexture {
    return this.outputTexture;
  }

  destroy(): void {
    this.outputTexture.destroy();
  }
}

const FUSED_DEPTH_OVERLAY_WGSL = `
@group(0) @binding(0) var tex_0: texture_2d<f32>;
@group(0) @binding(1) var tex_1: texture_2d<f32>;
@group(0) @binding(2) var tex_2: texture_2d<f32>;
@group(0) @binding(3) var mySampler: sampler;
@group(0) @binding(4) var tex_origin: texture_2d<f32>;
@group(0) @binding(5) var tex_out: texture_storage_2d<rgba16float, write>;
@compute
@workgroup_size(8, 8)
fn computeMain(@builtin(global_invocation_id) pixel: vec3u) {
  let loc: vec2u = pixel.xy / vec2u(2, 2);
  let sub_loc: vec2u = pixel.xy % vec2u(2, 2);
  let channel: u32 = sub_loc.y * 2 + sub_loc.x;
  let c2: f32 = textureLoad(tex_2, vec2i(loc), 0)[channel];
  let diff: vec4f = vec4f(
    textureLoad(tex_0, vec2i(loc), 0)[channel],
    textureLoad(tex_1, vec2i(loc), 0)[channel],
    c2,
    c2);
  let dim_out: vec2u = textureDimensions(tex_out);
  let uv: vec2f = (vec2f(pixel.xy) + vec2f(0.5)) / vec2f(dim_out);
  let origin: vec4f = textureSampleLevel(tex_origin, mySampler, uv, 0.0);
  textureStore(tex_out, pixel.xy, origin + diff);
}
`;

export class FusedDepthOverlay extends FusedConvPipelineBase {
  private readonly outputTexture: GPUTexture;

  constructor(options: {
    device: GPUDevice;
    diffTextures: GPUTexture[];
    originTexture: GPUTexture;
    name?: string;
  }) {
    const name = options.name ?? 'fused depth overlay';
    if (options.diffTextures.length !== 3) throw new Error('FusedDepthOverlay: expect 3 diff textures');
    const width = options.diffTextures[0]!.width * 2;
    const height = options.diffTextures[0]!.height * 2;
    const outputTexture = options.device.createTexture({
      label: `${name} output`,
      size: [width, height, 1],
      format: 'rgba16float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
    });
    const sampler = options.device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
    const { pipeline, bindGroup } = createFusedComputePipeline({
      device: options.device,
      name,
      code: FUSED_DEPTH_OVERLAY_WGSL,
      layoutEntries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: {} },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: {} },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: {} },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, sampler: {} },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, texture: {} },
        {
          binding: 5,
          visibility: GPUShaderStage.COMPUTE,
          storageTexture: { access: 'write-only', format: 'rgba16float' },
        },
      ],
      bindEntries: [
        { binding: 0, resource: options.diffTextures[0]!.createView() },
        { binding: 1, resource: options.diffTextures[1]!.createView() },
        { binding: 2, resource: options.diffTextures[2]!.createView() },
        { binding: 3, resource: sampler },
        { binding: 4, resource: options.originTexture.createView() },
        { binding: 5, resource: outputTexture.createView() },
      ],
    });
    super(pipeline, bindGroup, width, height);
    this.outputTexture = outputTexture;
  }

  getOutputTexture(): GPUTexture {
    return this.outputTexture;
  }

  destroy(): void {
    this.outputTexture.destroy();
  }
}
