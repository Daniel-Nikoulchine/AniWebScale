import type {
  Anime4KMode,
  Dimensions,
  EnhancementMode,
  QualityTier,
} from '../types';
import {
  ANIME4K_MODES as GENERATED_ANIME4K_MODES,
  type PresetGraphId,
  QUALITY_TIERS as GENERATED_QUALITY_TIERS,
} from './generated-preset-graph';
import type { RealEsrganCapHeight } from './realesrgan-auto-cap';

export const ANIME4K_MODES: readonly Anime4KMode[] = GENERATED_ANIME4K_MODES;
export const QUALITY_TIERS: readonly QualityTier[] = GENERATED_QUALITY_TIERS;
export const AI_UPSCALE_MODES = [
  'REALESRGAN',
] as const;
export const ENHANCEMENT_MODES: readonly EnhancementMode[] = [
  'OFF',
  ...ANIME4K_MODES,
  ...AI_UPSCALE_MODES,
];

export const DEFAULT_REALESRGAN_CAP_HEIGHT: RealEsrganCapHeight = 480;

export function isAnime4KMode(value: unknown): value is Anime4KMode {
  return typeof value === 'string' && ANIME4K_MODES.includes(value as Anime4KMode);
}

export function isEnhancementMode(value: unknown): value is EnhancementMode {
  return typeof value === 'string' && ENHANCEMENT_MODES.includes(value as EnhancementMode);
}

const DOUBLE_PASS_GRAPHS: Partial<Record<EnhancementMode, PresetGraphId>> = {
  AA: 'AA_FAST',
  BB: 'BB_FAST',
  CA: 'CA_FAST',
};

const RETIRED_MODES: ReadonlyMap<unknown, EnhancementMode> = new Map<unknown, EnhancementMode>([
  ['AA_FAST', 'AA'],
  ['BB_FAST', 'BB'],
  ['CA_FAST', 'CA'],
]);

export function presetGraphForMode<Mode extends EnhancementMode>(mode: Mode): Mode | PresetGraphId {
  return DOUBLE_PASS_GRAPHS[mode] ?? mode;
}

export function migrateRetiredMode(value: unknown): unknown {
  return RETIRED_MODES.get(value) ?? value;
}

export function isProcessingEnabled(mode: EnhancementMode): boolean {
  return mode !== 'OFF';
}

export function modeUsesQuality(mode: EnhancementMode): boolean {
  return ANIME4K_MODES.includes(mode as Anime4KMode);
}

export function isQualityTier(value: unknown): value is QualityTier {
  return typeof value === 'string' && QUALITY_TIERS.includes(value as QualityTier);
}

export function lowerQualityTier(quality: QualityTier): QualityTier {
  switch (quality) {
    case 'UL': return 'VL';
    case 'VL': return 'M';
    case 'M': return 'M';
  }
}

interface AutoTargetInput {
  playerWidth: number;
  playerHeight: number;
  devicePixelRatio: number;
  screenWidth: number;
  screenHeight: number;
  sourceWidth: number;
  sourceHeight: number;
}

export function calculateAutoTargetSize(input: AutoTargetInput): Dimensions {
  const dpr = Math.max(1, input.devicePixelRatio || 1);
  const screenWidth = Math.max(1, Math.floor(input.screenWidth * dpr));
  const screenHeight = Math.max(1, Math.floor(input.screenHeight * dpr));
  const availableWidth = Math.max(1, Math.min(screenWidth, Math.round(input.playerWidth * dpr)));
  const availableHeight = Math.max(1, Math.min(screenHeight, Math.round(input.playerHeight * dpr)));
  const sourceWidth = Math.max(1, input.sourceWidth || Math.round(input.playerWidth) || 1);
  const sourceHeight = Math.max(1, input.sourceHeight || Math.round(input.playerHeight) || 1);
  const aspect = sourceWidth / sourceHeight;

  let width = availableWidth;
  let height = Math.round(width / aspect);
  if (height > availableHeight) {
    height = availableHeight;
    width = Math.round(height * aspect);
  }

  return {
    width: Math.max(1, width),
    height: Math.max(1, height),
  };
}

export function calculateAutoTargetDimensions(video: HTMLVideoElement): Dimensions {
  const rect = video.getBoundingClientRect();
  return calculateAutoTargetSize({
    playerWidth: rect.width,
    playerHeight: rect.height,
    devicePixelRatio: window.devicePixelRatio || 1,
    screenWidth: window.screen.width,
    screenHeight: window.screen.height,
    sourceWidth: video.videoWidth,
    sourceHeight: video.videoHeight,
  });
}
