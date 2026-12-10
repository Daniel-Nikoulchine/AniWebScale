import type { ReadbackFormat } from '../shared/realesrgan-readback';
import type { PipelineGpuDevice } from './pipeline-types';
import type { RealEsrganModelAssets } from './realesrgan-model-assets';
import type { RealEsrganInferenceRunner } from './realesrgan-runner';
import { fullscreenQuadWGSL } from './renderer-presentation';

interface RealEsrganTilingConfig {
  maxTileSize: number;
  overlap: number;
  singleTileMaxHeight: number;
}

export const DEFAULT_REALESRGAN_TILING: RealEsrganTilingConfig = {
  maxTileSize: 512,
  overlap: 24,
  singleTileMaxHeight: 512,
};

export const POOL_MAX_TOTAL_BYTES = 512 * 1024 * 1024;

export const FATAL_INFERENCE_FAILURES = 4;

export function errorStack(error: unknown): string {
  try {
    const stack = (error as { stack?: unknown })?.stack;
    return typeof stack === 'string' && stack ? `\n${stack}` : '';
  } catch { void 0; }
  return '';
}

export const MAP_ASYNC_TIMEOUT_MS = 8000;
export const STALE_SKIP_BEHIND = 6;
export const downscaleWGSL = `
${fullscreenQuadWGSL}
@group(0) @binding(0) var sourceSampler: sampler;
@group(0) @binding(1) var sourceTexture: texture_2d<f32>;

@fragment
fn fragmentMain(@location(0) uv: vec2f) -> @location(0) vec4f {
  return textureSample(sourceTexture, sourceSampler, uv);
}
`;

export interface PipelineDescriptor {
  device: PipelineGpuDevice;
  inputTexture: GPUTexture;
  nativeDimensions?: { width: number; height: number };
  targetDimensions?: { width: number; height: number };
  params?: { [key: string]: unknown } | undefined;
  onDeviceContextLost?: () => void;
  onFatalInferenceFailure?: () => void;
}

export function isReadbackFormat(format: GPUTextureFormat): format is ReadbackFormat {
  return format === 'rgba8unorm' || format === 'rgba16float';
}

export function parseMaxInferenceHeight(params: { [key: string]: unknown } | undefined): number | null {
  const value = params?.maxInferenceHeight;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  return Math.floor(value);
}

export function runnerSupportsTargetDownscale(runner: RealEsrganInferenceRunner | null | undefined): boolean {
  return runner?.kind === 'native';
}

export interface RealEsrganRunnerBinding {
  runner: RealEsrganInferenceRunner;
  modelAssets: RealEsrganModelAssets;
  onRunnerDead?: (runner: RealEsrganInferenceRunner) => unknown;
}