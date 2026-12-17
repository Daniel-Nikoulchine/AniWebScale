import { Anime4KComputePipeline, dispatchAnime4KCompute } from '../shared/wgsl-rewrite';
import type { Anime4KPipeline } from './pipeline-types';

const clampWGSL = `
@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var output: texture_storage_2d<rgba16float, write>;

// Each 8 x 8 output tile reads a 2-pixel halo on each side.
var<workgroup> lumaTile: array<f32, 144>;
var<workgroup> horizontal: array<f32, 96>;

fn luma(color: vec4f) -> f32 {
  return dot(color, vec4f(0.299, 0.587, 0.114, 0.0));
}

@compute @workgroup_size(8, 8)
fn main(
  @builtin(global_invocation_id) id: vec3u,
  @builtin(local_invocation_id) local: vec3u,
  @builtin(local_invocation_index) lane: u32,
  @builtin(workgroup_id) tile: vec3u,
) {
  let size = textureDimensions(source);
  let edge = vec2i(size) - vec2i(1);
  let base = vec2i(tile.xy * 8u) - vec2i(2);
  for (var i = lane; i < 144u; i += 64u) {
    let sourcePixel = clamp(base + vec2i(i32(i % 12u), i32(i / 12u)), vec2i(0), edge);
    lumaTile[i] = luma(textureLoad(source, sourcePixel, 0));
  }
  workgroupBarrier();

  for (var i = lane; i < 96u; i += 64u) {
    let offset = (i / 8u) * 12u + i % 8u;
    var maximum = 0.0;
    for (var x = 0u; x < 5u; x += 1u) {
      maximum = max(maximum, lumaTile[offset + x]);
    }
    // Preserve the intermediate rounding of the old two-pass shader.
    horizontal[i] = quantizeToF16(maximum);
  }
  workgroupBarrier();

  // All lanes, including out-of-bounds lanes, must reach both barriers.
  if (any(id.xy >= size)) { return; }
  var maximum = 0.0;
  let offset = local.y * 8u + local.x;
  for (var y = 0u; y < 5u; y += 1u) {
    maximum = max(maximum, horizontal[offset + y * 8u]);
  }
  let pixel = vec2i(id.xy);
  let color = textureLoad(source, pixel, 0);
  let brightness = luma(color);
  let correction = brightness - min(brightness, maximum);
  textureStore(output, pixel, color - vec4f(correction, correction, correction, 0.0));
}
`;

export class ClampHighlights implements Anime4KPipeline {
  private readonly output: GPUTexture;
  private readonly clampPipeline: Anime4KComputePipeline;
  private readonly clampGroup: GPUBindGroup;

  constructor({ device, inputTexture }: { device: GPUDevice; inputTexture: GPUTexture }) {
    this.output = device.createTexture({
      label: 'ClampHighlights output',
      size: [inputTexture.width, inputTexture.height],
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
      format: 'rgba16float',
    });

    const layout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: {} },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, storageTexture: {
          access: 'write-only', format: 'rgba16float',
        } },
      ],
    });
    this.clampPipeline = new Anime4KComputePipeline(device, {
      label: 'ClampHighlights tiled',
      layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
      compute: { module: device.createShaderModule({ code: clampWGSL }), entryPoint: 'main' },
    });
    this.clampGroup = device.createBindGroup({
      layout,
      entries: [
        { binding: 0, resource: inputTexture.createView() },
        { binding: 1, resource: this.output.createView() },
      ],
    });
  }

  async prepare(): Promise<void> {
    await this.clampPipeline.prepare();
  }

  pass(encoder: GPUCommandEncoder): void {
    dispatchAnime4KCompute(
      encoder, this.clampPipeline.get(), this.clampGroup, this.output.width, this.output.height,
    );
  }

  getOutputTexture(): GPUTexture {
    return this.output;
  }

  destroy(): void {
    this.output.destroy();
  }
}
