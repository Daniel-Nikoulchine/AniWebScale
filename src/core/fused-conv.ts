import type { Anime4KPipeline } from './pipeline-types';
import { fuseConvShaders } from '../shared/wgsl-rewrite';

export class FusedConv2d implements Anime4KPipeline {
  readonly outputTextures: GPUTexture[];
  private readonly pipeline: GPUComputePipeline;
  private readonly bindGroup: GPUBindGroup;
  private readonly width: number;
  private readonly height: number;

  constructor(options: {
    device: GPUDevice;
    inputTextures: GPUTexture[];
    shaders: string[];
    name?: string;
  }) {
    const fused = fuseConvShaders(options.shaders);
    if (!fused) throw new Error('FusedConv2d: shaders cannot be fused');
    const name = options.name ?? 'fused conv2d';
    const inputTextures = [...options.inputTextures];
    const width = inputTextures[0].width;
    const height = inputTextures[0].height;
    this.width = width;
    this.height = height;
    this.outputTextures = options.shaders.map((_, i) => options.device.createTexture({
      label: `${name}_${i}`,
      size: [width, height, 1],
      format: 'rgba16float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
    }));
    const module = options.device.createShaderModule({ label: `${name} module`, code: fused });
    const entries: GPUBindGroupLayoutEntry[] = [];
    inputTextures.forEach((_, i) => {
      entries.push({ binding: i, visibility: GPUShaderStage.COMPUTE, texture: {} });
    });
    this.outputTextures.forEach((_, i) => {
      entries.push({
        binding: inputTextures.length + i,
        visibility: GPUShaderStage.COMPUTE,
        storageTexture: { access: 'write-only', format: 'rgba16float' },
      });
    });
    const layout = options.device.createBindGroupLayout({ label: `${name} layout`, entries });
    const bindEntries: GPUBindGroupEntry[] = inputTextures.map((texture, i) => ({
      binding: i,
      resource: texture.createView(),
    }));
    this.outputTextures.forEach((texture, i) => {
      bindEntries.push({ binding: inputTextures.length + i, resource: texture.createView() });
    });
    this.bindGroup = options.device.createBindGroup({ label: `${name} bind group`, layout, entries: bindEntries });
    this.pipeline = options.device.createComputePipeline({
      label: `${name} pipeline`,
      layout: options.device.createPipelineLayout({ bindGroupLayouts: [layout] }),
      compute: { module, entryPoint: 'computeMain' },
    });
  }

  pass(encoder: GPUCommandEncoder): void {
    const pass = encoder.beginComputePass();
    pass.setPipeline(this.pipeline);
    pass.setBindGroup(0, this.bindGroup);
    pass.dispatchWorkgroups(Math.ceil(this.width / 8), Math.ceil(this.height / 8));
    pass.end();
  }

  getOutputTexture(): GPUTexture {
    return this.outputTextures[this.outputTextures.length - 1];
  }

  destroy(): void {
    for (const texture of this.outputTextures) texture.destroy();
  }
}

export class FusedFinalDepthConv2d implements Anime4KPipeline {
  readonly outputTexture: GPUTexture;
  private readonly pipeline: GPUComputePipeline;
  private readonly bindGroup: GPUBindGroup;
  private readonly width: number;
  private readonly height: number;

  constructor(options: {
    device: GPUDevice;
    inputTextures: GPUTexture[];
    shaders: string[];
    originTexture: GPUTexture;
    shaderWGSL?: string;
    name?: string;
  }) {
    const fused = options.shaderWGSL ?? fuseConvShaders(options.shaders, { expandDepth: true });
    if (!fused) throw new Error('FusedFinalDepthConv2d: shaders cannot be fused with depth expansion');
    const name = options.name ?? 'fused final depth conv2d';
    const inputTextures = [...options.inputTextures];
    const width = inputTextures[0].width;
    const height = inputTextures[0].height;
    this.width = width;
    this.height = height;
    this.outputTexture = options.device.createTexture({
      label: `${name}_depth_texture`,
      size: [width * 2, height * 2, 1],
      format: 'rgba16float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
    });
    const module = options.device.createShaderModule({ label: `${name} module`, code: fused });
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
    const layout = options.device.createBindGroupLayout({ label: `${name} layout`, entries });
    const bindEntries: GPUBindGroupEntry[] = inputTextures.map((texture, i) => ({
      binding: i,
      resource: texture.createView(),
    }));
    bindEntries.push({ binding: inputTextures.length, resource: sampler });
    bindEntries.push({ binding: inputTextures.length + 1, resource: options.originTexture.createView() });
    bindEntries.push({ binding: inputTextures.length + 2, resource: this.outputTexture.createView() });
    this.bindGroup = options.device.createBindGroup({ label: `${name} bind group`, layout, entries: bindEntries });
    this.pipeline = options.device.createComputePipeline({
      label: `${name} pipeline`,
      layout: options.device.createPipelineLayout({ bindGroupLayouts: [layout] }),
      compute: { module, entryPoint: 'computeMain' },
    });
  }

  pass(encoder: GPUCommandEncoder): void {
    const pass = encoder.beginComputePass();
    pass.setPipeline(this.pipeline);
    pass.setBindGroup(0, this.bindGroup);
    pass.dispatchWorkgroups(Math.ceil(this.width / 8), Math.ceil(this.height / 8));
    pass.end();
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

export class FusedDepthOverlay implements Anime4KPipeline {
  private readonly pipeline: GPUComputePipeline;
  private readonly bindGroup: GPUBindGroup;
  private readonly outputTexture: GPUTexture;
  private readonly width: number;
  private readonly height: number;

  constructor(options: {
    device: GPUDevice;
    diffTextures: GPUTexture[];
    originTexture: GPUTexture;
    name?: string;
  }) {
    const name = options.name ?? 'fused depth overlay';
    if (options.diffTextures.length !== 3) throw new Error('FusedDepthOverlay: expect 3 diff textures');
    this.width = options.diffTextures[0].width * 2;
    this.height = options.diffTextures[0].height * 2;
    this.outputTexture = options.device.createTexture({
      label: `${name} output`,
      size: [this.width, this.height, 1],
      format: 'rgba16float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
    });
    const module = options.device.createShaderModule({ label: `${name} module`, code: FUSED_DEPTH_OVERLAY_WGSL });
    const sampler = options.device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
    const layout = options.device.createBindGroupLayout({
      label: `${name} layout`,
      entries: [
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
    });
    this.bindGroup = options.device.createBindGroup({
      label: `${name} bind group`,
      layout,
      entries: [
        { binding: 0, resource: options.diffTextures[0].createView() },
        { binding: 1, resource: options.diffTextures[1].createView() },
        { binding: 2, resource: options.diffTextures[2].createView() },
        { binding: 3, resource: sampler },
        { binding: 4, resource: options.originTexture.createView() },
        { binding: 5, resource: this.outputTexture.createView() },
      ],
    });
    this.pipeline = options.device.createComputePipeline({
      label: `${name} pipeline`,
      layout: options.device.createPipelineLayout({ bindGroupLayouts: [layout] }),
      compute: { module, entryPoint: 'computeMain' },
    });
  }

  pass(encoder: GPUCommandEncoder): void {
    const pass = encoder.beginComputePass();
    pass.setPipeline(this.pipeline);
    pass.setBindGroup(0, this.bindGroup);
    pass.dispatchWorkgroups(Math.ceil(this.width / 8), Math.ceil(this.height / 8));
    pass.end();
  }

  getOutputTexture(): GPUTexture {
    return this.outputTexture;
  }

  destroy(): void {
    this.outputTexture.destroy();
  }
}
