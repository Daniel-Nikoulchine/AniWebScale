import { textureInferenceLimit, type RealEsrganCapHeight } from '../shared/realesrgan-auto-cap';
import type { RealEsrganInferenceRunner } from './realesrgan-runner';
import { RealEsrganTextureFrame } from './realesrgan-texture-frame';
import { planReadback, type ReadbackFormat } from '../shared/realesrgan-readback';
import type { PipelineGpuDevice } from './pipeline-types';
import {
  downscaleWGSL,
  isReadbackFormat,
  parseMaxInferenceHeight,
} from './realesrgan-pipeline-helpers';
import type { RealEsrganReadbackDownscale } from './realesrgan-readback-strategy';
import { RealEsrganStagingSlots } from './realesrgan-staging-slots';

const MAX_STAGING_BUFFERS = 8;

function stagingBufferCount(runner: RealEsrganInferenceRunner | undefined, textureInference: boolean): number {
  if (!runner) return 0;
  const depth = runner.maxInFlight ?? 1;
  if (textureInference || !Number.isInteger(depth)) return 1;
  return Math.max(1, Math.min(MAX_STAGING_BUFFERS, depth));
}

interface RealEsrganPipelineSetupArgs {
  device: PipelineGpuDevice;
  inputTexture: GPUTexture;
  params: { [key: string]: unknown } | undefined;
  targetDimensions: { width: number; height: number } | undefined;
  runner: RealEsrganInferenceRunner | undefined;
}

interface RealEsrganOutputPlan {
  readonly outputWidth: number;
  readonly outputHeight: number;
  readonly transportTargetWidth: number;
  readonly transportTargetHeight: number;
}

interface RealEsrganPipelineSetup extends RealEsrganOutputPlan {
  readonly capLimit: RealEsrganCapHeight | null;
  readonly readbackFormat: ReadbackFormat;
  readonly inferenceWidth: number;
  readonly inferenceHeight: number;
  readonly downscale: RealEsrganReadbackDownscale | null;
  readonly readbackBytesPerRow: number;
  readonly readbackByteLength: number;
  readonly textureInference: boolean;
  readonly stagingSlots: RealEsrganStagingSlots;
  readonly outputTexture: GPUTexture;
  readonly primePipeline: GPURenderPipeline;
  readonly inputBindGroup: GPUBindGroup;
}

export function planRealEsrganOutput(
  runnerKind: RealEsrganInferenceRunner['kind'],
  inferenceWidth: number,
  inferenceHeight: number,
  targetDimensions: { width: number; height: number } | undefined,
): RealEsrganOutputPlan {
  const fullWidth = inferenceWidth * 4;
  const fullHeight = inferenceHeight * 4;
  const targetWidth = Math.floor(targetDimensions?.width ?? 0);
  const targetHeight = Math.floor(targetDimensions?.height ?? 0);
  if (runnerKind !== 'native' || targetWidth <= 0 || targetHeight <= 0
      || (targetWidth >= fullWidth && targetHeight >= fullHeight)) {
    return {
      outputWidth: fullWidth, outputHeight: fullHeight, transportTargetWidth: 0, transportTargetHeight: 0,
    };
  }
  let width = Math.min(targetWidth, fullWidth);
  let height = Math.round(width * fullHeight / fullWidth);
  if (height > targetHeight) {
    height = Math.min(targetHeight, fullHeight);
    width = Math.round(height * fullWidth / fullHeight);
  }
  return {
    outputWidth: width, outputHeight: height, transportTargetWidth: width, transportTargetHeight: height,
  };
}

export function createRealEsrganPipelineSetup({
  device,
  inputTexture,
  params,
  targetDimensions,
  runner,
}: RealEsrganPipelineSetupArgs): RealEsrganPipelineSetup {
  const inputWidth = inputTexture.width;
  const inputHeight = inputTexture.height;

  if (!isReadbackFormat(inputTexture.format)) {
    throw new Error(`RealESRGAN cannot read back texture format ${inputTexture.format}.`);
  }
  const readbackFormat: ReadbackFormat = inputTexture.format;

  const limit = runner?.kind === 'wgpu'
    ? textureInferenceLimit(inputWidth, inputHeight, runner.maxTexturePixels ?? Infinity, runner.maxFrameDim ?? Infinity)
    : null;
  const inferenceHeight = Math.min(inputHeight, parseMaxInferenceHeight(params) ?? inputHeight, limit?.height ?? inputHeight);
  const inferenceWidth = Math.max(1, Math.round(inputWidth * inferenceHeight / inputHeight));
  const textureInference = !!runner?.runTexture
    && (runner.maxTexturePixels === undefined || inferenceWidth * inferenceHeight <= runner.maxTexturePixels);

  const output = planRealEsrganOutput(runner?.kind, inferenceWidth, inferenceHeight, targetDimensions);

  const inputLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: {} },
    ],
  });
  const module = device.createShaderModule({ code: downscaleWGSL });
  const layout = device.createPipelineLayout({ bindGroupLayouts: [inputLayout] });
  const createPipeline = (label: string, format: GPUTextureFormat) => device.createRenderPipeline({
    label,
    layout,
    vertex: { module, entryPoint: 'vertexMain' },
    fragment: { module, entryPoint: 'fragmentMain', targets: [{ format }] },
    primitive: { topology: 'triangle-list' },
  });
  const inputBindGroup = device.createBindGroup({
    layout: inputLayout,
    entries: [
      { binding: 0, resource: device.createSampler({ minFilter: 'linear', magFilter: 'linear' }) },
      { binding: 1, resource: inputTexture.createView() },
    ],
  });
  const primePipeline = createPipeline('RealESRGAN output prime', 'rgba8unorm');
  let downscale: RealEsrganReadbackDownscale | null = null;
  if (runner && !textureInference && (inferenceWidth !== inputWidth || inferenceHeight !== inputHeight)) {
    const texture = device.createTexture({
      label: 'RealESRGAN inference downscale',
      size: [inferenceWidth, inferenceHeight, 1],
      format: readbackFormat,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC | GPUTextureUsage.TEXTURE_BINDING,
    });
    const pipeline = readbackFormat === 'rgba8unorm'
      ? primePipeline
      : createPipeline('RealESRGAN downscale', readbackFormat);
    downscale = { texture, pipeline, bindGroup: inputBindGroup };
  }

  const plan = planReadback(inferenceWidth, inferenceHeight, readbackFormat);
  const readbackBytesPerRow = plan.bytesPerRow;
  const readbackByteLength = plan.byteLength;
  const stagingSlots = new RealEsrganStagingSlots(device, {
    count: stagingBufferCount(runner, textureInference),
    size: textureInference ? RealEsrganTextureFrame.readbackBytes : Math.max(1, plan.byteLength),
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    label: 'RealESRGAN readback staging',
  });

  const outputTexture = device.createTexture({
    label: 'RealESRGAN output',
    size: [output.outputWidth, output.outputHeight, 1],
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
  });

  return {
    capLimit: limit?.cap ?? null,
    readbackFormat,
    inferenceWidth,
    inferenceHeight,
    ...output,
    downscale,
    readbackBytesPerRow,
    readbackByteLength,
    textureInference,
    stagingSlots,
    outputTexture,
    primePipeline,
    inputBindGroup,
  };
}
