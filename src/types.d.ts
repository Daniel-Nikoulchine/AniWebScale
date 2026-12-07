import '@webgpu/types';

import type {
  Anime4KMode as GeneratedAnime4KMode,
  QualityTier as GeneratedQualityTier,
} from './shared/generated-preset-graph';
import type { RealEsrganCapHeight } from './shared/realesrgan-auto-cap';

declare global {
  const __ANIME4K_E2E__: boolean;
}

type Anime4KMode = GeneratedAnime4KMode;
type AiUpscaleMode =
  | 'REALESRGAN';
type EnhancementMode = 'OFF' | Anime4KMode | AiUpscaleMode;
type QualityTier = GeneratedQualityTier;
type RenderBackend = 'auto' | 'webgpu' | 'native';

type RealEsrganPrecision = 'fp32' | 'fp16' | 'int8';

type PerformanceTier = 'performance' | 'balanced' | 'quality' | 'ultra';
type BaseMode = 'A' | 'B' | 'C' | 'A+A' | 'B+B' | 'C+A';

interface Anime4KWebExtSettings {
  extensionEnabled: boolean;
  mode: EnhancementMode;
  quality: QualityTier;
  backend: RenderBackend;
  statsEnabled: boolean;
  autoFullscreenEnabled: boolean;
  frameGenerationEnabled: boolean;
  realesrganCapHeight: RealEsrganCapHeight;
}

interface LocalSettings {
  hasCompletedOnboarding: boolean;
  siteAccessModelAcknowledged: boolean;
  verboseLogging: boolean;
}

interface RenderStats {
  fps: number;
  renderMs: number;
  droppedFrames: number;
  warning: boolean;
  realesrgan?: RealEsrganPhaseStats;
  frameBudgetMs?: number;
}

interface RealEsrganPhaseStats {
  readbackMs: number;
  inferMs: number;
  composeMs: number;
  runnerPct: number;
  gpuComposePct: number;
  nativePct: number;
  precision?: RealEsrganPrecision;
  count: number;
  enhancedFps?: number;
}

interface VideoEnhancer {
  destroy: () => void;
  stopEnhancement: (options?: { stopNative?: boolean; releaseClaim?: boolean }) => Promise<void>;
  isActive: () => boolean;
  updateSettings: (settings: Anime4KWebExtSettings) => Promise<void>;
  getVideoElement: () => HTMLVideoElement;
  detach: () => void;
  reattach: (newVideo: HTMLVideoElement) => Promise<void>;
}

interface EnhancementEffect {
  id: string;
  name: string;
  className: string;
  params?: { [key: string]: unknown };
  upscaleFactor?: number;
  webgpuAvailable?: boolean;
  alwaysApply?: boolean;
}

interface Dimensions {
  width: number;
  height: number;
}

export {
  Anime4KMode,
  AiUpscaleMode,
  EnhancementMode,
  QualityTier,
  RenderBackend,
  RealEsrganCapHeight,
  RealEsrganPrecision,
  PerformanceTier,
  BaseMode,
  Anime4KWebExtSettings,
  LocalSettings,
  RenderStats,
  RealEsrganPhaseStats,
  VideoEnhancer,
  EnhancementEffect,
  Dimensions,
};
