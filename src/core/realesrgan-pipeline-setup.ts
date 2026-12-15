import { RealEsrganTextureFrame } from './realesrgan-texture-frame';
import { planReadback, type ReadbackFormat } from '../shared/realesrgan-readback';
import type { RealEsrganBufferPool } from '../shared/realesrgan-buffer-pool';
import type { PipelineGpuDevice } from './pipeline-types';
import {
  downscaleWGSL,
  isReadbackFormat,
  parseMaxInferenceHeight,
} from './realesrgan-pipeline-helpers';
import { RealEsrganPipelineOutput } from './realesrgan-pipeline-output';
import { RealEsrganStagingSlots } from './realesrgan-staging-slots';

interface RealEsrganPipelineSetupArgs {
  device: PipelineGpuDevice;
  inputTexture: GPUTexture;
  params: { [key: string]: unknown } | undefined;
  targetDimensions: { width: number; height: number } | undefined;
  supportsTargetDownscale: boolean;
  downscaleBindGroupLayout: GPUBindGroupLayout;
  stagingBufferCount: number;
  supportsTextureInference: boolean;
  maxTextureInferencePixels?: number | undefined;
  pool: RealEsrganBufferPool;
  onPresentedDropped: () => void;
}

interface RealEsrganPipelineSetup {
  readonly inputWidth: number;
  readonly inputHeight: number;
  readonly readbackFormat: ReadbackFormat;
  readonly inferenceWidth: number;
  readonly inferenceHeight: number;
  readonly outputWidth: number;
  readonly outputHeight: number;
  readonly transportTargetWidth: number;
  readonly transportTargetHeight: number;
  readonly downscaleTexture: GPUTexture | null;
  readonly downscalePipeline: GPURenderPipeline | null;
  readonly downscaleBindGroup: GPUBindGroup | null;
  readonly readbackBytesPerRow: number;
  readonly readbackByteLength: number;
  readonly textureInference: boolean;
  readonly stagingSlots: RealEsrganStagingSlots;
  readonly outputTexture: GPUTexture;
  readonly primePipeline: GPURenderPipeline;
  readonly primeBindGroup: GPUBindGroup;
  readonly output: RealEsrganPipelineOutput;
}

export function createRealEsrganPipelineSetup({
  device,
  inputTexture,
  params,
  targetDimensions,
  supportsTargetDownscale,
  downscaleBindGroupLayout,
  stagingBufferCount,
  supportsTextureInference,
  maxTextureInferencePixels,
  pool,
  onPresentedDropped,
}: RealEsrganPipelineSetupArgs): RealEsrganPipelineSetup {
  const inputWidth = inputTexture.width;
  const inputHeight = inputTexture.height;

  if (!isReadbackFormat(inputTexture.format)) {
    throw new Error(`RealESRGAN cannot read back texture format ${inputTexture.format}.`);
  }
  const readbackFormat: ReadbackFormat = inputTexture.format;

  const maxHeight = parseMaxInferenceHeight(params);
  let inferenceWidth: number;
  let inferenceHeight: number;
  if (maxHeight !== null && inputHeight > maxHeight) {
    inferenceHeight = maxHeight;
    inferenceWidth = Math.max(1, Math.round(inputWidth * maxHeight / inputHeight));
  } else {
    inferenceHeight = inputHeight;
    inferenceWidth = inputWidth;
  }

  const textureInference = supportsTextureInference
    && (maxTextureInferencePixels === undefined
      || inferenceWidth * inferenceHeight <= maxTextureInferencePixels);

  const fullOutW = inferenceWidth * 4;
  const fullOutH = inferenceHeight * 4;
  const targetW = Math.floor(targetDimensions?.width ?? 0);
  const targetH = Math.floor(targetDimensions?.height ?? 0);
  let outputWidth: number;
  let outputHeight: number;
  let transportTargetWidth: number;
  let transportTargetHeight: number;
  if (supportsTargetDownscale && targetW > 0 && targetH > 0 && (targetW < fullOutW || targetH < fullOutH)) {
    const byWidth = Math.min(targetW, fullOutW);
    const byHeight = Math.round(byWidth * fullOutH / fullOutW);
    if (byHeight <= targetH) {
      outputWidth = byWidth;
      outputHeight = byHeight;
    } else {
      outputHeight = Math.min(targetH, fullOutH);
      outputWidth = Math.round(outputHeight * fullOutW / fullOutH);
    }
    transportTargetWidth = outputWidth;
    transportTargetHeight = outputHeight;
  } else {
    outputWidth = fullOutW;
    outputHeight = fullOutH;
    transportTargetWidth = 0;
    transportTargetHeight = 0;
  }

  let downscaleTexture: GPUTexture | null = null;
  let downscalePipeline: GPURenderPipeline | null = null;
  let downscaleBindGroup: GPUBindGroup | null = null;
  if (inferenceWidth !== inputWidth || inferenceHeight !== inputHeight) {
    downscaleTexture = device.createTexture({
      label: 'RealESRGAN inference downscale',
      size: [inferenceWidth, inferenceHeight, 1],
      format: readbackFormat,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC | GPUTextureUsage.TEXTURE_BINDING,
    });
    downscalePipeline = device.createRenderPipeline({
      label: 'RealESRGAN downscale',
      layout: device.createPipelineLayout({ bindGroupLayouts: [downscaleBindGroupLayout] }),
      vertex: {
        module: device.createShaderModule({ code: downscaleWGSL }),
        entryPoint: 'vertexMain',
      },
      fragment: {
        module: device.createShaderModule({ code: downscaleWGSL }),
        entryPoint: 'fragmentMain',
        targets: [{ format: readbackFormat }],
      },
      primitive: { topology: 'triangle-list' },
    });
    downscaleBindGroup = device.createBindGroup({
      layout: downscaleBindGroupLayout,
      entries: [
        { binding: 0, resource: device.createSampler({ minFilter: 'linear', magFilter: 'linear' }) },
        { binding: 1, resource: inputTexture.createView() },
      ],
    });
  }

  const plan = planReadback(inferenceWidth, inferenceHeight, readbackFormat);
  const readbackBytesPerRow = plan.bytesPerRow;
  const readbackByteLength = plan.byteLength;
  const stagingSlots = new RealEsrganStagingSlots(device, {
    count: textureInference ? 1 : stagingBufferCount,
    size: textureInference ? RealEsrganTextureFrame.readbackBytes : Math.max(1, plan.byteLength),
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    label: 'RealESRGAN readback staging',
  });

  const outputTexture = device.createTexture({
    label: 'RealESRGAN output',
    size: [outputWidth, outputHeight, 1],
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
  });
  const primePipeline = device.createRenderPipeline({
    label: 'RealESRGAN output prime',
    layout: device.createPipelineLayout({ bindGroupLayouts: [downscaleBindGroupLayout] }),
    vertex: {
      module: device.createShaderModule({ code: downscaleWGSL }),
      entryPoint: 'vertexMain',
    },
    fragment: {
      module: device.createShaderModule({ code: downscaleWGSL }),
      entryPoint: 'fragmentMain',
      targets: [{ format: 'rgba8unorm' }],
    },
    primitive: { topology: 'triangle-list' },
  });
  const primeBindGroup = device.createBindGroup({
    layout: downscaleBindGroupLayout,
    entries: [
      { binding: 0, resource: device.createSampler({ minFilter: 'linear', magFilter: 'linear' }) },
      { binding: 1, resource: inputTexture.createView() },
    ],
  });
  const output = new RealEsrganPipelineOutput(
    device, outputTexture, outputWidth, outputHeight,
    inferenceWidth, inferenceHeight, pool,
    onPresentedDropped,
  );

  return {
    inputWidth,
    inputHeight,
    readbackFormat,
    inferenceWidth,
    inferenceHeight,
    outputWidth,
    outputHeight,
    transportTargetWidth,
    transportTargetHeight,
    downscaleTexture,
    downscalePipeline,
    downscaleBindGroup,
    readbackBytesPerRow,
    readbackByteLength,
    textureInference,
    stagingSlots,
    outputTexture,
    primePipeline,
    primeBindGroup,
    output,
  };
}
