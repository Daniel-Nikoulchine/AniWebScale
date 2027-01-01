import * as Anime4K from 'anime4k-webgpu';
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
import { GENERATED_ANIME4K_WEBGPU_MODELS } from '../../.tmp/anime4k-bench/generated-anime4k-webgpu-models';
import { CNN_SOFT_UL_OUTPUT } from '../../src/shared/generated-soft-output';
import { createGeneratedPipelineClass } from '../../src/shared/anime4k-pipelines';
import { createAnime4kWebgpuPipelineClass } from './anime4k-webgpu-pipeline';
import { createAnime4KShaderDevice, encodeAnime4KPass, prepareAnime4KConvs } from '../../src/shared/wgsl-rewrite';
import { resolvePresetGraph } from '../../src/utils/effect-chain-templates';
import type { PresetGraphId } from '../../src/shared/generated-preset-graph';
import type { QualityTier } from '../../src/types';
import type { Anime4KPipeline, PipelineConstructor } from '../../src/core/pipeline-types';

type BenchVariant = 'vendor' | 'generated' | 'production';

interface BenchSpec {
  mode: PresetGraphId;
  quality: QualityTier;
  sourceWidth: number;
  sourceHeight: number;
  targetWidth: number;
  targetHeight: number;
  warmup: number;
  iterations: number;
  variant: BenchVariant;
  chain?: { className: string; upscaleFactor?: number }[];
}

interface BenchPassResult {
  index: number;
  className: string;
  gpuMsMedian: number;
}

interface BenchResult {
  adapter: string;
  pipelineCount: number;
  outputWidth: number;
  outputHeight: number;
  gpuMsMedian: number;
  gpuMsMean: number;
  gpuMsP95: number;
  wallMsMedian: number;
  errors: string[];
  passes?: BenchPassResult[];
}

let device: GPUDevice | null = null;
let anime4kDevice: GPUDevice | null = null;
let adapterDescription = 'unknown WebGPU adapter';

const localConstructors: Record<string, PipelineConstructor> = {
  CNNSoftUL: createGeneratedPipelineClass('CNNSoftUL', GENERATED_KERNELS.CNNSoftUL, CNN_SOFT_UL_OUTPUT),
  DenoiseCNNx2M: createGeneratedPipelineClass('DenoiseCNNx2M', GENERATED_KERNELS.DenoiseCNNx2M),
  DenoiseCNNx2UL: createGeneratedPipelineClass('DenoiseCNNx2UL', GENERATED_KERNELS.DenoiseCNNx2UL),
};

const productionModule = {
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

const tiledConstructors: Record<string, PipelineConstructor> = Object.fromEntries(
  Object.entries(GENERATED_ANIME4K_WEBGPU_MODELS)
    .map(([className, model]) => [className, createAnime4kWebgpuPipelineClass(model)]),
);

function constructorFor(className: string, variant: BenchVariant): PipelineConstructor | undefined {
  const module = Anime4K as Record<string, unknown>;
  if (variant === 'generated') {
    const tiled = tiledConstructors[className];
    if (tiled) return tiled;
  }
  if (variant === 'production') {
    return localConstructors[className]
      ?? productionModule[className] as PipelineConstructor | undefined;
  }
  return localConstructors[className] ?? module[className] as PipelineConstructor | undefined;
}

function buildPipelines(
  gpu: GPUDevice,
  pipelineDevice: GPUDevice,
  input: GPUTexture,
  spec: BenchSpec,
): { pipelines: Anime4KPipeline[]; classNames: string[]; width: number; height: number } {
  const source = { width: spec.sourceWidth, height: spec.sourceHeight };
  const target = { width: spec.targetWidth, height: spec.targetHeight };
  const effects = spec.chain
    ?? scheduleEffectsForTarget(resolvePresetGraph(spec.mode, spec.quality), source, target).effects;
  const pipelines: Anime4KPipeline[] = [];
  let current = input;
  let width = spec.sourceWidth;
  let height = spec.sourceHeight;
  for (const effect of effects) {
    const Constructor = constructorFor(effect.className, spec.variant);
    if (!Constructor) throw new Error(`Missing WebGPU kernel ${effect.className}`);
    const pipeline = new Constructor({
      device: spec.variant === 'generated' ? gpu : pipelineDevice,
      inputTexture: current,
      nativeDimensions: { width, height },
      targetDimensions: target,
    });
    pipelines.push(pipeline);
    current = pipeline.getOutputTexture();
    width = current.width;
    height = current.height;
  }
  return { pipelines, classNames: effects.map(effect => effect.className), width, height };
}

async function initialize(sourceWidth: number, sourceHeight: number): Promise<void> {
  if (device) return;
  if (!navigator.gpu) throw new Error('WebGPU is unavailable');
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
  if (!adapter) throw new Error('No WebGPU adapter was found');
  const information = adapter.info as GPUAdapterInfo | undefined;
  adapterDescription = information?.description || `${information?.vendor ?? ''} ${information?.architecture ?? ''}`.trim() || 'WebGPU adapter';
  const requiredFeatures: GPUFeatureName[] = [];
  if (adapter.features.has('timestamp-query')) requiredFeatures.push('timestamp-query');
  if (adapter.features.has('shader-f16')) requiredFeatures.push('shader-f16');
  device = await adapter.requestDevice({ requiredFeatures });
  anime4kDevice = createAnime4KShaderDevice(device);
  (globalThis as { __benchFeatureTimestamp?: boolean }).__benchFeatureTimestamp = device.features.has('timestamp-query');
  void sourceWidth;
  void sourceHeight;
}

function createSourceTexture(width: number, height: number): GPUTexture {
  const gpu = device as GPUDevice;
  const texture = gpu.createTexture({
    label: 'Anime4K bench source',
    size: [width, height, 1],
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  const bytes = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const o = (y * width + x) * 4;
      bytes[o] = (x * 7 + y * 3) & 0xff;
      bytes[o + 1] = (x * 3 - y * 5) & 0xff;
      bytes[o + 2] = (x ^ y) & 0xff;
      bytes[o + 3] = 255;
    }
  }
  gpu.queue.writeTexture(
    { texture },
    bytes,
    { bytesPerRow: width * 4, rowsPerImage: height },
    [width, height, 1],
  );
  return texture;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.floor(sorted.length * p));
  return sorted[index];
}

async function runBench(spec: BenchSpec): Promise<BenchResult> {
  await initialize(spec.sourceWidth, spec.sourceHeight);
  const gpu = device as GPUDevice;
  const pipelineDevice = anime4kDevice as GPUDevice;
  const input = createSourceTexture(spec.sourceWidth, spec.sourceHeight);
  const errors: string[] = [];
  const onUncaptured = (event: GPUUncapturedErrorEvent) => {
    errors.push(String((event.error as Error)?.message ?? event.error));
  };
  gpu.addEventListener('uncapturederror', onUncaptured);
  gpu.pushErrorScope('validation');
  let built: { pipelines: Anime4KPipeline[]; classNames: string[]; width: number; height: number };
  try {
    built = buildPipelines(gpu, pipelineDevice, input, spec);
    if (spec.variant === 'production') {
      await Promise.all([
        prepareAnime4KConvs(pipelineDevice),
        ...built.pipelines.map(pipeline => pipeline.prepare?.()),
      ]);
    }
  } catch (error) {
    errors.push(`build: ${String(error)}`);
    built = { pipelines: [], classNames: [], width: 0, height: 0 };
  }
  const buildError = await gpu.popErrorScope();
  if (buildError) errors.push(`build-scope: ${buildError.message}`);
  const { pipelines, classNames, width, height } = built;

  const hasTimestamps = gpu.features.has('timestamp-query');
  let querySet: GPUQuerySet | null = null;
  let resolveBuffer: GPUBuffer | null = null;
  let readBuffer: GPUBuffer | null = null;
  let timestampPeriod = 1;
  const queryCount = pipelines.length + 1;
  if (hasTimestamps) {
    querySet = gpu.createQuerySet({ type: 'timestamp', count: queryCount });
    resolveBuffer = gpu.createBuffer({ size: queryCount * 8, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
    readBuffer = gpu.createBuffer({ size: queryCount * 8, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    timestampPeriod = (gpu.queue as GPUQueue & { getTimestampPeriod?: () => number }).getTimestampPeriod?.() ?? 1;
  }

  const encodeFrame = (): GPUBuffer => {
    const encoder = gpu.createCommandEncoder({ label: 'Anime4K bench frame' });
    const marker = (boundary: number) => {
      const pass = encoder.beginComputePass({
        timestampWrites: { querySet: querySet as GPUQuerySet, beginningOfPassWriteIndex: boundary },
      });
      pass.end();
    };
    if (querySet) marker(0);
    pipelines.forEach((pipeline, index) => {
      if (spec.variant === 'production') encodeAnime4KPass(pipeline, encoder);
      else pipeline.pass(encoder);
      if (querySet) marker(index + 1);
    });
    if (querySet) {
      encoder.resolveQuerySet(querySet, 0, queryCount, resolveBuffer as GPUBuffer, 0);
      encoder.copyBufferToBuffer(resolveBuffer as GPUBuffer, 0, readBuffer as GPUBuffer, 0, queryCount * 8);
    }
    gpu.queue.submit([encoder.finish()]);
    return readBuffer as GPUBuffer;
  };

  const total = spec.warmup + spec.iterations;
  const gpuSamples: number[] = [];
  const passSamples: number[][] = pipelines.map(() => []);
  const wallSamples: number[] = [];
  for (let index = 0; index < total; index += 1) {
    const started = performance.now();
    const read = encodeFrame();
    if (hasTimestamps && read) {
      await read.mapAsync(GPUMapMode.READ);
      const view = new BigUint64Array(read.getMappedRange().slice(0));
      read.unmap();
      const tickDelta = Number(view[queryCount - 1] - view[0]);
      if (index >= spec.warmup) {
        gpuSamples.push(tickDelta * timestampPeriod / 1e6);
        pipelines.forEach((_, passIndex) => {
          const delta = Number(view[passIndex + 1] - view[passIndex]);
          passSamples[passIndex].push(delta * timestampPeriod / 1e6);
        });
      }
    } else {
      await gpu.queue.onSubmittedWorkDone();
    }
    if (index >= spec.warmup) wallSamples.push(performance.now() - started);
  }

  const result: BenchResult = {
    adapter: adapterDescription,
    pipelineCount: pipelines.length,
    outputWidth: width,
    outputHeight: height,
    gpuMsMedian: gpuSamples.length ? median(gpuSamples) : Number.NaN,
    gpuMsMean: gpuSamples.length ? gpuSamples.reduce((a, b) => a + b, 0) / gpuSamples.length : Number.NaN,
    gpuMsP95: gpuSamples.length ? percentile(gpuSamples, 0.95) : Number.NaN,
    wallMsMedian: wallSamples.length ? median(wallSamples) : Number.NaN,
    errors,
    passes: pipelines.map((_, index) => ({
      index,
      className: classNames[index] ?? `pipeline_${index}`,
      gpuMsMedian: passSamples[index].length ? median(passSamples[index]) : Number.NaN,
    })),
  };

  gpu.removeEventListener('uncapturederror', onUncaptured);
  pipelines.forEach(pipeline => pipeline.destroy?.());
  input.destroy();
  querySet?.destroy();
  resolveBuffer?.destroy();
  readBuffer?.destroy();
  return result;
}

Object.assign(globalThis, { runAnime4KBench: runBench });
