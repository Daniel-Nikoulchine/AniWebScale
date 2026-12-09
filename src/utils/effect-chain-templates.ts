import type {
  Anime4KMode,
  EnhancementEffect,
  EnhancementMode,
  QualityTier,
  RealEsrganCapHeight,
} from '../types';
import {
  OFFICIAL_PRESET_GRAPHS,
  type PresetStep,
} from '../shared/generated-preset-graph';
import { DEFAULT_REALESRGAN_CAP_HEIGHT, isAnime4KMode } from '../shared/presets';
import { findEffect, resolveAiUpscaleEffect } from './effects-map';

export { OFFICIAL_PRESET_GRAPHS };

function classNameForStep(step: PresetStep, quality: QualityTier): string {
  switch (step) {
    case 'ClampHighlights': return 'ClampHighlights';
    case 'Restore': return `CNN${quality}`;
    case 'RestoreSoft': return `CNNSoft${quality}`;
    case 'Upscale': return `CNNx2${quality}`;
    case 'DenoiseUpscale': return `DenoiseCNNx2${quality}`;
  }
}

function lowerQualityTier(quality: QualityTier): QualityTier {
  switch (quality) {
    case 'UL': return 'VL';
    case 'VL': return 'M';
    case 'M': return 'M';
  }
}

export function resolvePresetGraph(mode: Anime4KMode, quality: QualityTier): EnhancementEffect[] {
  const isFast = mode.endsWith('_FAST');
  const steps = OFFICIAL_PRESET_GRAPHS[mode];
  const firstUpscaleIndex = steps.findIndex(step => step === 'Upscale' || step === 'DenoiseUpscale');
  const insertAutoDownscalePre = isFast && firstUpscaleIndex >= 0
    && steps.slice(firstUpscaleIndex + 1).some(step => step === 'Restore' || step === 'RestoreSoft');
  let pastFirstUpscale = false;
  const effects: EnhancementEffect[] = [];
  steps.forEach((step, index) => {
    const stepQuality = isFast && pastFirstUpscale ? lowerQualityTier(quality) : quality;
    effects.push(findEffect(classNameForStep(step, stepQuality)));
    if (step === 'Upscale' || step === 'DenoiseUpscale') pastFirstUpscale = true;
    if (insertAutoDownscalePre && index === firstUpscaleIndex) {
      effects.push(findEffect('AutoDownscalePre'));
    }
  });
  return effects;
}

export function resolveEnhancementGraph(
  mode: EnhancementMode,
  quality: QualityTier,
  realesrganCapHeight: RealEsrganCapHeight = DEFAULT_REALESRGAN_CAP_HEIGHT,
): EnhancementEffect[] {
  if (mode === 'OFF') return [];
  return isAnime4KMode(mode)
    ? resolvePresetGraph(mode, quality)
    : [resolveAiUpscaleEffect(mode, realesrganCapHeight)];
}
