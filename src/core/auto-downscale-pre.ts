import { Anime4KComputePipeline, dispatchAnime4KCompute } from '../shared/wgsl-rewrite';
import type { Dimensions } from '../types';
import type { Anime4KPipeline } from './pipeline-types';

const downscaleWGSL = `
@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var sourceSampler: sampler;
@group(0) @binding(2) var output: texture_storage_2d<rgba16float, write>;
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let size = textureDimensions(output);
  if (any(id.xy >= size)) { return; }
  let uv = (vec2f(id.xy) + vec2f(0.5)) / vec2f(size);
  textureStore(output, vec2i(id.xy), textureSampleLevel(source, sourceSampler, uv, 0.0));
}
`;

export class AutoDownscalePre implements Anime4KPipeline {
  private readonly output: GPUTexture;
  private readonly outputWidth: number;
  private readonly outputHeight: number;
  private readonly computePipeline: Anime4KComputePipeline;
  private readonly computeGroup: GPUBindGroup;

  constructor({
    device,
    inputTexture,
    targetDimensions,
    params,
  }: {
    device: GPUDevice;
    inputTexture: GPUTexture;
    targetDimensions?: Dimensions;
    params?: { [key: string]: unknown } | undefined;
  }) {
    const inputWidth = inputTexture.width;
    const inputHeight = inputTexture.height;
    const paramWidth = typeof params?.width === 'number' ? params.width : undefined;
    const paramHeight = typeof params?.height === 'number' ? params.height : undefined;
    const desiredWidth = targetDimensions?.width ?? paramWidth;
    const desiredHeight = targetDimensions?.height ?? paramHeight;
    const useTarget = desiredWidth !== undefined && desiredHeight !== undefined
      && inputWidth > desiredWidth && inputHeight > desiredHeight;
    this.outputWidth = useTarget ? Math.max(1, Math.floor(desiredWidth)) : inputWidth;
    this.outputHeight = useTarget ? Math.max(1, Math.floor(desiredHeight)) : inputHeight;
    const usage = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING;
    this.output = device.createTexture({
      label: 'AutoDownscalePre output',
      size: [this.outputWidth, this.outputHeight],
      usage,
      format: 'rgba16float',
    });
    const sampler = device.createSampler({
      magFilter: 'linear',
      minFilter: 'linear',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
    });
    const layout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: {} },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, sampler: {} },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, storageTexture: {
          access: 'write-only', format: 'rgba16float',
        } },
      ],
    });
    this.computePipeline = new Anime4KComputePipeline(device, {
      label: 'AutoDownscalePre',
      layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
      compute: { module: device.createShaderModule({ code: downscaleWGSL }), entryPoint: 'main' },
    });
    this.computeGroup = device.createBindGroup({
      layout,
      entries: [
        { binding: 0, resource: inputTexture.createView() },
        { binding: 1, resource: sampler },
        { binding: 2, resource: this.output.createView() },
      ],
    });
  }

  async prepare(): Promise<void> {
    await this.computePipeline.prepare();
  }

  pass(encoder: GPUCommandEncoder): void {
    dispatchAnime4KCompute(
      encoder,
      this.computePipeline.get(),
      this.computeGroup,
      this.outputWidth,
      this.outputHeight,
    );
  }

  getOutputTexture(): GPUTexture {
    return this.output;
  }

  getOutputDimensions(): { width: number; height: number } {
    return { width: this.outputWidth, height: this.outputHeight };
  }

  destroy(): void {
    this.output.destroy();
  }
}
