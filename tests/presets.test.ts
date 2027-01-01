import { describe, expect, it } from 'vitest';
import {
  ANIME4K_MODES,
  AI_UPSCALE_MODES,
  ENHANCEMENT_MODES,
  QUALITY_TIERS,
  calculateAutoTargetSize,
  isProcessingEnabled,
  modeUsesQuality,
} from '../src/shared/presets';
import {
  scheduleEffectsForTarget,
  scheduledEffectPipelineKey,
} from '../src/shared/effect-scheduling';
import { PRESET_GRAPH_IDS } from '../src/shared/generated-preset-graph';
import {
  OFFICIAL_PRESET_GRAPHS,
  resolveEnhancementGraph,
  resolvePresetGraph,
} from '../src/utils/effect-chain-templates';

describe('official Anime4K presets', () => {
  it('offers six modes and runs the double-pass modes on their economical graphs', () => {
    expect(ANIME4K_MODES).toEqual(['A', 'B', 'C', 'AA', 'BB', 'CA']);
    for (const quality of QUALITY_TIERS) {
      for (const mode of ['A', 'B', 'C'] as const) {
        expect(resolveEnhancementGraph(mode, quality)).toEqual(resolvePresetGraph(mode, quality));
      }
      for (const mode of ['AA', 'BB', 'CA'] as const) {
        expect(resolveEnhancementGraph(mode, quality)).toEqual(resolvePresetGraph(`${mode}_FAST`, quality));
      }
    }
  });

  it('uses the official nine processing graphs', () => {
    expect(OFFICIAL_PRESET_GRAPHS).toEqual({
      A: ['ClampHighlights', 'Restore', 'Upscale'],
      B: ['ClampHighlights', 'RestoreSoft', 'Upscale'],
      C: ['ClampHighlights', 'DenoiseUpscale'],
      AA: ['ClampHighlights', 'Restore', 'Upscale', 'Restore', 'Upscale'],
      BB: ['ClampHighlights', 'RestoreSoft', 'Upscale', 'RestoreSoft', 'Upscale'],
      CA: ['ClampHighlights', 'DenoiseUpscale', 'Restore', 'Upscale'],
      AA_FAST: ['ClampHighlights', 'Restore', 'Upscale', 'Restore', 'Upscale'],
      BB_FAST: ['ClampHighlights', 'RestoreSoft', 'Upscale', 'RestoreSoft', 'Upscale'],
      CA_FAST: ['ClampHighlights', 'DenoiseUpscale', 'Restore', 'Upscale'],
    });
  });

  it('resolves every graph at the explicitly selected quality', () => {
    const lowerTier = { UL: 'VL', VL: 'M', M: 'M' } as const;
    for (const mode of PRESET_GRAPH_IDS) {
      const steps = OFFICIAL_PRESET_GRAPHS[mode];
      const firstUpscaleIndex = steps.findIndex(step => step === 'Upscale' || step === 'DenoiseUpscale');
      for (const quality of QUALITY_TIERS) {
        const effects = resolvePresetGraph(mode, quality);
        expect(effects.length).toBe(mode.endsWith('_FAST') ? steps.length + 1 : steps.length);
        effects.forEach((effect, index) => {
          if (effect.className === 'ClampHighlights' || effect.className === 'AutoDownscalePre') return;
          const expectedQuality = mode.endsWith('_FAST') && index > firstUpscaleIndex
            ? lowerTier[quality]
            : quality;
          expect(effect.className.endsWith(expectedQuality)).toBe(true);
        });
      }
    }
  });

  it('resolves the fast variants with the second stage one tier lower', () => {
    expect(resolvePresetGraph('AA_FAST', 'UL').map(effect => effect.className)).toEqual([
      'ClampHighlights', 'CNNUL', 'CNNx2UL', 'AutoDownscalePre', 'CNNVL', 'CNNx2VL',
    ]);
    expect(resolvePresetGraph('AA_FAST', 'VL').map(effect => effect.className)).toEqual([
      'ClampHighlights', 'CNNVL', 'CNNx2VL', 'AutoDownscalePre', 'CNNM', 'CNNx2M',
    ]);
    expect(resolvePresetGraph('BB_FAST', 'UL').map(effect => effect.className)).toEqual([
      'ClampHighlights', 'CNNSoftUL', 'CNNx2UL', 'AutoDownscalePre', 'CNNSoftVL', 'CNNx2VL',
    ]);
    expect(resolvePresetGraph('CA_FAST', 'UL').map(effect => effect.className)).toEqual([
      'ClampHighlights', 'DenoiseCNNx2UL', 'AutoDownscalePre', 'CNNVL', 'CNNx2VL',
    ]);
    expect(resolvePresetGraph('CA_FAST', 'VL').map(effect => effect.className)).toEqual([
      'ClampHighlights', 'DenoiseCNNx2VL', 'AutoDownscalePre', 'CNNM', 'CNNx2M',
    ]);
    expect(resolvePresetGraph('AA_FAST', 'M').map(effect => effect.className)).toEqual([
      'ClampHighlights', 'CNNM', 'CNNx2M', 'AutoDownscalePre', 'CNNM', 'CNNx2M',
    ]);
    expect(resolvePresetGraph('AA', 'M').map(effect => effect.className)).toEqual([
      'ClampHighlights', 'CNNM', 'CNNx2M', 'CNNM', 'CNNx2M',
    ]);
  });

  it('applies the official 1.2x upscale condition used by the native graph', () => {
    const source = { width: 1920, height: 1080 };
    const target = { width: 2560, height: 1440 };
    expect(scheduleEffectsForTarget(resolvePresetGraph('A', 'M'), source, target).effects
      .map(effect => effect.className)).toEqual(['ClampHighlights', 'CNNM', 'CNNx2M']);
    expect(scheduleEffectsForTarget(resolvePresetGraph('AA', 'M'), source, target).effects
      .map(effect => effect.className)).toEqual(['ClampHighlights', 'CNNM', 'CNNx2M', 'CNNM']);
    expect(scheduleEffectsForTarget(resolvePresetGraph('AA', 'M'), source, source).effects
      .map(effect => effect.className)).toEqual(['ClampHighlights', 'CNNM', 'CNNM']);
    expect(scheduleEffectsForTarget(
      resolvePresetGraph('AA', 'M'),
      source,
      { width: 7680, height: 4320 },
    ).effects.map(effect => effect.className)).toEqual([
      'ClampHighlights', 'CNNM', 'CNNx2M', 'CNNM', 'CNNx2M',
    ]);
  });

  it('downscales to the target before the second restore in fast modes when overshot', () => {
    const source = { width: 1280, height: 720 };
    const fastEffects = resolvePresetGraph('AA_FAST', 'UL');
    const to1080 = scheduleEffectsForTarget(fastEffects, source, { width: 1920, height: 1080 });
    expect(to1080.effects.map(effect => effect.className)).toEqual([
      'ClampHighlights', 'CNNUL', 'CNNx2UL', 'AutoDownscalePre', 'CNNVL',
    ]);
    expect(to1080.effects.find(effect => effect.className === 'AutoDownscalePre')?.params)
      .toEqual({ width: 1920, height: 1080 });
    expect(to1080.finalDimensions).toEqual({ width: 1920, height: 1080 });
    expect(fastEffects.find(effect => effect.className === 'AutoDownscalePre')?.params).toBeUndefined();

    const to4k = scheduleEffectsForTarget(fastEffects, source, { width: 3840, height: 2160 });
    expect(to4k.effects.map(effect => effect.className)).toEqual([
      'ClampHighlights', 'CNNUL', 'CNNx2UL', 'CNNVL', 'CNNx2VL',
    ]);

    const baseTo1080 = scheduleEffectsForTarget(
      resolvePresetGraph('AA', 'UL'),
      source,
      { width: 1920, height: 1080 },
    );
    expect(baseTo1080.effects.map(effect => effect.className)).toEqual([
      'ClampHighlights', 'CNNUL', 'CNNx2UL', 'CNNUL',
    ]);
    const baseTo4k = scheduleEffectsForTarget(
      resolvePresetGraph('AA', 'UL'),
      source,
      { width: 3840, height: 2160 },
    );
    expect(baseTo4k.effects.map(effect => effect.className)).toEqual([
      'ClampHighlights', 'CNNUL', 'CNNx2UL', 'CNNUL', 'CNNx2UL',
    ]);
  });

  it('changes the pipeline key when the fast-mode resize target changes', () => {
    const source = { width: 1280, height: 720 };
    const effects = resolvePresetGraph('AA_FAST', 'UL');
    const first = scheduledEffectPipelineKey(effects, source, { width: 1920, height: 1080 });
    const second = scheduledEffectPipelineKey(effects, source, { width: 2400, height: 1350 });
    expect(second).not.toBe(first);
  });

  it('reuses a compiled pipeline until the scheduled effect graph changes', () => {
    const source = { width: 1920, height: 1080 };
    const effects = resolvePresetGraph('A', 'M');
    const first = scheduledEffectPipelineKey(effects, source, { width: 2560, height: 1440 });
    const resized = scheduledEffectPipelineKey(effects, source, { width: 3000, height: 1688 });
    const belowThreshold = scheduledEffectPipelineKey(effects, source, { width: 2200, height: 1238 });

    expect(resized).toBe(first);
    expect(belowThreshold).not.toBe(first);
  });

  it('exposes the Real-ESRGAN anime upscaler at a fixed scale', () => {
    expect(AI_UPSCALE_MODES).toEqual([
      'REALESRGAN',
    ]);
    expect(resolveEnhancementGraph('REALESRGAN', 'M')[0]).toMatchObject({
      className: 'RealEsrganX4', upscaleFactor: 4, alwaysApply: true,
    });
  });

  it('maps the RealESRGAN cap preset to maxInferenceHeight', () => {
    expect(resolveEnhancementGraph('REALESRGAN', 'M')[0].params).toMatchObject({
      maxInferenceHeight: 480,
    });
    expect(resolveEnhancementGraph('REALESRGAN', 'M', 720)[0].params).toMatchObject({
      maxInferenceHeight: 720,
    });
    expect(resolveEnhancementGraph('REALESRGAN', 'M', 1080)[0].params).toMatchObject({
      maxInferenceHeight: 1080,
    });
    expect(resolveEnhancementGraph('REALESRGAN', 'M', 1440)[0].params).toMatchObject({
      maxInferenceHeight: 1440,
    });
    expect(resolveEnhancementGraph('REALESRGAN', 'M', 2160)[0].params).toMatchObject({
      maxInferenceHeight: 2160,
    });
    expect(resolveEnhancementGraph('REALESRGAN', 'M', 432)[0].params).toMatchObject({
      maxInferenceHeight: 432,
    });
    expect(resolveEnhancementGraph('REALESRGAN', 'M', 405)[0].params).toMatchObject({
      maxInferenceHeight: 405,
    });
  });

  it('exposes an off mode that disables processing', () => {
    expect(ENHANCEMENT_MODES[0]).toBe('OFF');
    expect(resolveEnhancementGraph('OFF', 'M')).toEqual([]);
    expect(modeUsesQuality('OFF')).toBe(false);
    expect(isProcessingEnabled('OFF')).toBe(false);
  });

  it('targets physical player pixels and preserves source aspect ratio', () => {
    expect(calculateAutoTargetSize({
      playerWidth: 1280,
      playerHeight: 720,
      devicePixelRatio: 2,
      screenWidth: 1280,
      screenHeight: 720,
      sourceWidth: 1920,
      sourceHeight: 1080,
    })).toEqual({ width: 2560, height: 1440 });

    expect(calculateAutoTargetSize({
      playerWidth: 1000,
      playerHeight: 1000,
      devicePixelRatio: 1,
      screenWidth: 2560,
      screenHeight: 1440,
      sourceWidth: 1920,
      sourceHeight: 1080,
    })).toEqual({ width: 1000, height: 563 });
  });
});
