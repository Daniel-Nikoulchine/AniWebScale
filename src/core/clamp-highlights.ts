import { Anime4KComputePipeline, dispatchAnime4KCompute } from '../shared/wgsl-rewrite';
import type { Anime4KPipeline } from './pipeline-types';

const lumaWGSL = `
fn luma(color: vec4f) -> f32 {
  return dot(color, vec4f(0.299, 0.587, 0.114, 0.0));
}
`;

const horizontalWGSL = `
@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var horizontal: texture_storage_2d<r32float, write>;
${lumaWGSL}
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let size = textureDimensions(source);
  if (any(id.xy >= size)) { return; }
  let pixel = vec2i(id.xy);
  var maximum = 0.0;
  for (var x = -2; x <= 2; x += 1) {
    let neighbor = vec2i(clamp(pixel.x + x, 0, i32(size.x) - 1), pixel.y);
    maximum = max(maximum, luma(textureLoad(source, neighbor, 0)));
  }
  textureStore(horizontal, pixel, vec4f(quantizeToF16(maximum), 0.0, 0.0, 0.0));
}
`;

const clampWGSL = `
@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var horizontal: texture_2d<f32>;
@group(0) @binding(2) var output: texture_storage_2d<rgba16float, write>;
${lumaWGSL}
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let size = textureDimensions(source);
  if (any(id.xy >= size)) { return; }
  let pixel = vec2i(id.xy);
  var maximum = 0.0;
  for (var y = -2; y <= 2; y += 1) {
    let neighbor = vec2i(pixel.x, clamp(pixel.y + y, 0, i32(size.y) - 1));
    maximum = max(maximum, textureLoad(horizontal, neighbor, 0).x);
  }
  let color = textureLoad(source, pixel, 0);
  let brightness = luma(color);
  let correction = brightness - min(brightness, maximum);
  textureStore(output, pixel, color - vec4f(correction, correction, correction, 0.0));
}
`;

export class ClampHighlights implements Anime4KPipeline {
  private readonly horizontal: GPUTexture;
  private readonly output: GPUTexture;
  private readonly horizontalPipeline: Anime4KComputePipeline;
  private readonly horizontalGroup: GPUBindGroup;
  private readonly clampPipeline: Anime4KComputePipeline;
  private readonly clampGroup: GPUBindGroup;

  constructor({ device, inputTexture }: { device: GPUDevice; inputTexture: GPUTexture }) {
    const size = [inputTexture.width, inputTexture.height];
    const usage = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING;
    this.horizontal = device.createTexture({ label: 'Horizontal luma', size, usage, format: 'r32float' });
    this.output = device.createTexture({ label: 'ClampHighlights output', size, usage, format: 'rgba16float' });

    const horizontalLayout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: {} },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, storageTexture: {
          access: 'write-only', format: 'r32float',
        } },
      ],
    });
    this.horizontalPipeline = new Anime4KComputePipeline(device, {
      label: 'ClampHighlights horizontal',
      layout: device.createPipelineLayout({ bindGroupLayouts: [horizontalLayout] }),
      compute: { module: device.createShaderModule({ code: horizontalWGSL }), entryPoint: 'main' },
    });
    this.horizontalGroup = device.createBindGroup({
      layout: horizontalLayout,
      entries: [
        { binding: 0, resource: inputTexture.createView() },
        { binding: 1, resource: this.horizontal.createView() },
      ],
    });

    const layout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: {} },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, storageTexture: {
          access: 'write-only', format: 'rgba16float',
        } },
      ],
    });
    this.clampPipeline = new Anime4KComputePipeline(device, {
      label: 'ClampHighlights vertical and apply',
      layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
      compute: { module: device.createShaderModule({ code: clampWGSL }), entryPoint: 'main' },
    });
    this.clampGroup = device.createBindGroup({
      layout,
      entries: [
        { binding: 0, resource: inputTexture.createView() },
        { binding: 1, resource: this.horizontal.createView() },
        { binding: 2, resource: this.output.createView() },
      ],
    });
  }

  async prepare(): Promise<void> {
    await Promise.all([this.horizontalPipeline.prepare(), this.clampPipeline.prepare()]);
  }

  pass(encoder: GPUCommandEncoder): void {
    const { width, height } = this.output;
    dispatchAnime4KCompute(encoder, this.horizontalPipeline.get(), this.horizontalGroup, width, height);
    dispatchAnime4KCompute(encoder, this.clampPipeline.get(), this.clampGroup, width, height);
  }

  getOutputTexture(): GPUTexture {
    return this.output;
  }

  destroy(): void {
    this.horizontal.destroy();
    this.output.destroy();
  }
}
