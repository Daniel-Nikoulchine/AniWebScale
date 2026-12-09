import type { AiUpscaleMode, EnhancementEffect, QualityTier, RealEsrganCapHeight } from '../types';
import { DEFAULT_REALESRGAN_CAP_HEIGHT } from '../shared/presets';

const restore = (quality: QualityTier): EnhancementEffect => ({
  id: `anime4k/Restore/CNN${quality}`,
  name: `Restore CNN (${quality})`,
  className: `CNN${quality}`,
});

const restoreSoft = (quality: QualityTier): EnhancementEffect => ({
  id: `anime4k/Restore/CNNSoft${quality}`,
  name: `Restore CNN Soft (${quality})`,
  className: `CNNSoft${quality}`,
  webgpuAvailable: true,
});

const upscale = (quality: QualityTier): EnhancementEffect => ({
  id: `anime4k/Upscale/CNNx2${quality}`,
  name: `Upscale CNN x2 (${quality})`,
  className: `CNNx2${quality}`,
  upscaleFactor: 2,
});

const denoiseUpscale = (quality: QualityTier): EnhancementEffect => ({
  id: `anime4k/Upscale/DenoiseCNNx2${quality}`,
  name: `Upscale and denoise CNN x2 (${quality})`,
  className: `DenoiseCNNx2${quality}`,
  upscaleFactor: 2,
  webgpuAvailable: true,
});

const AVAILABLE_EFFECTS: EnhancementEffect[] = [
  {
    id: 'anime4k/Helper/ClampHighlights',
    name: 'Clamp Highlights',
    className: 'ClampHighlights',
  },
  {
    id: 'anime4k/Helper/AutoDownscalePre',
    name: 'Auto Downscale Pre',
    className: 'AutoDownscalePre',
    resizeToTarget: true,
  },
  ...(['M', 'VL', 'UL'] as const).flatMap(quality => [
    restore(quality),
    restoreSoft(quality),
    upscale(quality),
    denoiseUpscale(quality),
  ]),
];

export function findEffect(className: string): EnhancementEffect {
  const effect = AVAILABLE_EFFECTS.find(candidate => candidate.className === className);
  if (!effect) throw new Error(`Unknown Anime4K effect: ${className}`);
  return effect;
}

export function resolveAiUpscaleEffect(
  mode: AiUpscaleMode,
  capHeight: RealEsrganCapHeight = DEFAULT_REALESRGAN_CAP_HEIGHT,
): EnhancementEffect {
  if (mode === 'REALESRGAN') {
    return {
      id: 'realesrgan/animevideo-v3/x4',
      name: 'Real-ESRGAN AnimeVideo v3 x4',
      className: 'RealEsrganX4',
      upscaleFactor: 4,
      alwaysApply: true,
      webgpuAvailable: true,
      params: { maxInferenceHeight: capHeight },
    };
  }
  throw new Error(`Unknown AI upscale mode: ${String(mode)}`);
}
