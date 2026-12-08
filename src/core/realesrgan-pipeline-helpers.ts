import {
  REALESRGAN_ERROR_CODES,
  withRealEsrganCode,
} from '../shared/realesrgan-error-codes';
import type { ReadbackFormat } from '../shared/realesrgan-readback';
import type { PipelineGpuDevice } from './pipeline-types';
import type { RealEsrganModelAssets } from './realesrgan-model-assets';
import type { RealEsrganInferenceRunner } from './realesrgan-worker-client';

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

export function errorMessage(error: unknown): string {
  try {
    const message = (error as { message?: unknown })?.message;
    if (typeof message === 'string' && message) return message;
  } catch { void 0; }
  try {
    return String(error);
  } catch {
    return '<unreadable cross-compartment error>';
  }
}

export function errorStack(error: unknown): string {
  try {
    const stack = (error as { stack?: unknown })?.stack;
    return typeof stack === 'string' && stack ? `\n${stack}` : '';
  } catch { void 0; }
  return '';
}

export const MAP_ASYNC_TIMEOUT_MS = 8000;
export const STALE_SKIP_BEHIND = 6;
export const SESSION_CREATE_TIMEOUT_MS = 30_000;
export const SESSION_RUN_TIMEOUT_MS = 30_000;

export async function withInferenceTimeout<T>(operation: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(withRealEsrganCode(
          new Error(message), REALESRGAN_ERROR_CODES.PIPELINE_INFER_RETRY,
        )), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

type OrtTensorConstructor = typeof import('onnxruntime-web')['Tensor'];

let ortTensorPromise: Promise<OrtTensorConstructor> | null = null;

export function loadOrtTensor(): Promise<OrtTensorConstructor> {
  ortTensorPromise ??= import('onnxruntime-web').then(
    module => module.Tensor,
    error => {
      ortTensorPromise = null;
      throw error;
    },
  );
  return ortTensorPromise;
}

export const downscaleWGSL = `
struct VertexOutput {
  @builtin(position) position: vec4f,
  @location(0) uv: vec2f,
}

@vertex
fn vertexMain(@builtin(vertex_index) index: u32) -> VertexOutput {
  const positions = array(
    vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0),
    vec2f(1.0, 1.0), vec2f(-1.0, 1.0), vec2f(1.0, -1.0)
  );
  const uvs = array(
    vec2f(0.0, 1.0), vec2f(1.0, 1.0), vec2f(0.0, 0.0),
    vec2f(1.0, 0.0), vec2f(0.0, 0.0), vec2f(1.0, 1.0)
  );
  var output: VertexOutput;
  output.position = vec4f(positions[index], 0.0, 1.0);
  output.uv = uvs[index];
  return output;
}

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
  params?: { [key: string]: unknown };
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