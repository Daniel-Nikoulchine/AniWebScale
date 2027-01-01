import { AutoDownscalePre } from '../../src/core/auto-downscale-pre';
import { ClampHighlights } from '../../src/core/clamp-highlights';
import { CNNM, CNNSoftM, CNNx2M } from 'anime4k-webgpu/quality-m';
import { CNNVL } from 'anime4k-webgpu/cnn-vl';
import { CNNSoftVL } from 'anime4k-webgpu/cnn-soft-vl';
import { CNNx2VL } from 'anime4k-webgpu/cnnx2-vl';
import { DenoiseCNNx2VL } from 'anime4k-webgpu/denoise-cnnx2-vl';
import { CNNUL } from 'anime4k-webgpu/cnn-ul';
import { CNNx2UL } from 'anime4k-webgpu/cnnx2-ul';
import { scheduleEffectsForTarget } from '../../src/shared/effect-scheduling';
import { GENERATED_KERNELS } from '../../src/shared/generated-kernels';
import { CNN_SOFT_UL_OUTPUT } from '../../src/shared/generated-soft-output';
import { createGeneratedPipelineClass } from '../../src/shared/anime4k-pipelines';
import { createAnime4KShaderDevice, encodeAnime4KPass, prepareAnime4KConvs } from '../../src/shared/wgsl-rewrite';
import { resolvePresetGraph } from '../../src/utils/effect-chain-templates';
import type { PresetGraphId } from '../../src/shared/generated-preset-graph';
import type { QualityTier } from '../../src/types';
import type { Anime4KPipeline, PipelineConstructor } from '../../src/core/pipeline-types';

const SOURCE_WIDTH = 96;
const SOURCE_HEIGHT = 54;

let device: GPUDevice | null = null;
let anime4kDevice: GPUDevice | null = null;
let sourceTexture: GPUTexture | null = null;
let copyPipeline: GPUComputePipeline | null = null;
let adapterDescription = 'unknown WebGPU adapter';

function decodeFixture(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  if (binary.length !== SOURCE_WIDTH * SOURCE_HEIGHT * 4) {
    throw new Error('Fixture must be exactly one 96x54 RGBA8 frame');
  }
  const pixels = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) pixels[index] = binary.charCodeAt(index);
  return pixels;
}

async function initialize(fixtureBase64: string): Promise<void> {
  if (device) return;
  if (!navigator.gpu) throw new Error('WebGPU is unavailable');
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
  if (!adapter) throw new Error('No WebGPU adapter was found');
  const information = adapter.info;
  adapterDescription = information?.description || `${information?.vendor ?? ''} ${information?.architecture ?? ''}`.trim() || 'WebGPU adapter';
  device = await adapter.requestDevice({ requiredFeatures: adapter.features.has('shader-f16') ? ['shader-f16'] : [] });
  anime4kDevice = createAnime4KShaderDevice(device);
  sourceTexture = device.createTexture({
    label: 'Anime4K golden source',
    size: [SOURCE_WIDTH, SOURCE_HEIGHT, 1],
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  device.queue.writeTexture(
    { texture: sourceTexture },
    decodeFixture(fixtureBase64),
    { bytesPerRow: SOURCE_WIDTH * 4, rowsPerImage: SOURCE_HEIGHT },
    [SOURCE_WIDTH, SOURCE_HEIGHT, 1],
  );
  copyPipeline = device.createComputePipeline({
    layout: 'auto',
    compute: {
      module: device.createShaderModule({
        code: `
          @group(0) @binding(0) var inputTexture: texture_2d<f32>;
          @group(0) @binding(1) var outputTexture: texture_storage_2d<rgba16float, write>;
          @compute @workgroup_size(8, 8)
          fn main(@builtin(global_invocation_id) pixel: vec3u) {
            let size = textureDimensions(outputTexture);
            if (pixel.x >= size.x || pixel.y >= size.y) { return; }
            textureStore(outputTexture, pixel.xy, textureLoad(inputTexture, vec2i(pixel.xy), 0));
          }
        `,
      }),
      entryPoint: 'main',
    },
  });
}

async function runGolden(
  mode: PresetGraphId,
  quality: QualityTier,
  fixtureBase64: string,
  targetScale: number,
) {
  await initialize(fixtureBase64);
  const gpu = device as GPUDevice;
  gpu.pushErrorScope('validation');
  let validationError: GPUError | null;
  let result: Awaited<ReturnType<typeof readGolden>>;
  try {
    result = await readGolden(gpu, mode, quality, targetScale);
  } finally {
    validationError = await gpu.popErrorScope();
  }
  if (validationError) throw new Error(validationError.message);
  return result;
}

async function readGolden(
  gpu: GPUDevice,
  mode: PresetGraphId,
  quality: QualityTier,
  targetScale: number,
): Promise<{
  adapter: string;
  base64: string;
  width: number;
  height: number;
}> {
  const pipelineDevice = anime4kDevice as GPUDevice;
  const input = sourceTexture as GPUTexture;
  const targetWidth = SOURCE_WIDTH * targetScale;
  const targetHeight = SOURCE_HEIGHT * targetScale;
  const effects = scheduleEffectsForTarget(
    resolvePresetGraph(mode, quality),
    { width: SOURCE_WIDTH, height: SOURCE_HEIGHT },
    { width: targetWidth, height: targetHeight },
  ).effects;
  const module = {
    AutoDownscalePre,
    ClampHighlights,
    CNNM,
    CNNSoftM,
    CNNx2M,
    CNNVL,
    CNNSoftVL,
    CNNx2VL,
    DenoiseCNNx2VL,
    CNNUL,
    CNNx2UL,
  } as Record<string, unknown>;
  const local: Record<string, PipelineConstructor> = {
    CNNSoftUL: createGeneratedPipelineClass('CNNSoftUL', GENERATED_KERNELS.CNNSoftUL, CNN_SOFT_UL_OUTPUT),
    DenoiseCNNx2M: createGeneratedPipelineClass('DenoiseCNNx2M', GENERATED_KERNELS.DenoiseCNNx2M),
    DenoiseCNNx2UL: createGeneratedPipelineClass('DenoiseCNNx2UL', GENERATED_KERNELS.DenoiseCNNx2UL),
  };
  const pipelines: Anime4KPipeline[] = [];
  let current = input;
  let width = SOURCE_WIDTH;
  let height = SOURCE_HEIGHT;
  for (const effect of effects) {
    const Constructor = local[effect.className]
      ?? module[effect.className] as PipelineConstructor | undefined;
    if (!Constructor) throw new Error(`Missing exact WebGPU kernel ${effect.className}`);
    const pipeline = new Constructor({
      device: pipelineDevice,
      inputTexture: current,
      nativeDimensions: { width, height },
      targetDimensions: { width: targetWidth, height: targetHeight },
    });
    pipelines.push(pipeline);
    current = pipeline.getOutputTexture();
    width = current.width;
    height = current.height;
  }
  if (width !== targetWidth || height !== targetHeight) {
    throw new Error(`Unexpected WebGPU output size ${width}x${height}`);
  }
  await Promise.all([
    prepareAnime4KConvs(pipelineDevice),
    ...pipelines.map(pipeline => pipeline.prepare?.()),
  ]);

  const readable = gpu.createTexture({
    size: [width, height, 1],
    format: 'rgba16float',
    usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC,
  });
  const tightBytesPerRow = width * 8;
  const bytesPerRow = Math.ceil(tightBytesPerRow / 256) * 256;
  const output = gpu.createBuffer({
    size: bytesPerRow * height,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  const encoder = gpu.createCommandEncoder();
  pipelines.forEach(pipeline => encodeAnime4KPass(pipeline, encoder));
  const pass = encoder.beginComputePass();
  pass.setPipeline(copyPipeline as GPUComputePipeline);
  pass.setBindGroup(0, gpu.createBindGroup({
    layout: (copyPipeline as GPUComputePipeline).getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: current.createView() },
      { binding: 1, resource: readable.createView() },
    ],
  }));
  pass.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(height / 8));
  pass.end();
  encoder.copyTextureToBuffer(
    { texture: readable },
    { buffer: output, bytesPerRow, rowsPerImage: height },
    [width, height, 1],
  );
  gpu.queue.submit([encoder.finish()]);
  await output.mapAsync(GPUMapMode.READ);
  const mapped = new Uint8Array(output.getMappedRange()).slice();
  const bytes = new Uint8Array(tightBytesPerRow * height);
  for (let y = 0; y < height; y += 1) {
    bytes.set(mapped.subarray(y * bytesPerRow, y * bytesPerRow + tightBytesPerRow), y * tightBytesPerRow);
  }
  output.unmap();
  output.destroy();
  readable.destroy();

  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return {
    adapter: adapterDescription,
    base64: btoa(binary),
    width,
    height,
  };
}

Object.assign(globalThis, { runAnime4KGolden: runGolden });
