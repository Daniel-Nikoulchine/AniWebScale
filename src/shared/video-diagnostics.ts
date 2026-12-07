import type { Dimensions, EnhancementMode, QualityTier } from '../types';
import { isEnhancementMode, isQualityTier } from './presets';
import { isRealEsrganCapHeight, type RealEsrganCapHeight } from './realesrgan-auto-cap';

const PRESENTATION_PATHS = ['idle', 'starting', 'webgpu', 'native-windows'] as const;
const INFERENCE_PATHS = ['none', 'pending', 'anime4k', 'webgpu-worker', 'wasm', 'native-vulkan', 'native-windows'] as const;

export interface VideoDiagnostics {
  presentation: (typeof PRESENTATION_PATHS)[number];
  inference: (typeof INFERENCE_PATHS)[number];
  mode: EnhancementMode | null;
  quality: QualityTier | null;
  source: Dimensions;
  output: Dimensions | null;
  effectiveCap: RealEsrganCapHeight | null;
  fps: number | null;
  lastError: string | null;
}

function isDimensions(value: unknown): value is Dimensions {
  return !!value && typeof value === 'object' && 'width' in value && 'height' in value
    && typeof value.width === 'number' && Number.isInteger(value.width) && value.width >= 0
    && typeof value.height === 'number' && Number.isInteger(value.height) && value.height >= 0;
}

function isVideoDiagnostics(value: unknown): value is VideoDiagnostics {
  if (!value || typeof value !== 'object') return false;
  return 'presentation' in value && PRESENTATION_PATHS.some(path => path === value.presentation)
    && 'inference' in value && INFERENCE_PATHS.some(path => path === value.inference)
    && 'mode' in value && (value.mode === null || isEnhancementMode(value.mode))
    && 'quality' in value && (value.quality === null || isQualityTier(value.quality))
    && 'source' in value && isDimensions(value.source)
    && 'output' in value && (value.output === null || isDimensions(value.output))
    && 'effectiveCap' in value && (value.effectiveCap === null || isRealEsrganCapHeight(value.effectiveCap))
    && 'fps' in value && (value.fps === null || (typeof value.fps === 'number' && Number.isFinite(value.fps) && value.fps >= 0))
    && 'lastError' in value && (value.lastError === null || typeof value.lastError === 'string');
}

export function parseVideoDiagnosticsReply(value: unknown): VideoDiagnostics[] {
  if (!value || typeof value !== 'object' || !('videos' in value) || !Array.isArray(value.videos)) return [];
  return value.videos.filter(isVideoDiagnostics);
}
