import type { Dimensions, EnhancementEffect } from '../types';

interface ScheduledEffects {
  effects: EnhancementEffect[];
  finalDimensions: Dimensions;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'undefined';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right));
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${stableStringify(entry)}`).join(',')}}`;
}

function effectPipelineKey(effect: EnhancementEffect, sourceHeight: number): string {
  let params = effect.params ?? null;
  if (params && typeof params.maxInferenceHeight === 'number') {
    params = {
      ...params,
      maxInferenceHeight: Math.min(params.maxInferenceHeight, sourceHeight),
    };
  }
  return stableStringify([
    effect.className,
    params,
    effect.upscaleFactor ?? 1,
  ]);
}

export function scheduleEffectsForTarget(
  effects: readonly EnhancementEffect[],
  sourceDimensions: Dimensions,
  targetDimensions: Dimensions,
): ScheduledEffects {
  let width = Math.max(1, sourceDimensions.width);
  let height = Math.max(1, sourceDimensions.height);
  const scheduled: EnhancementEffect[] = [];

  for (const effect of effects) {
    if (effect.resizeToTarget) {
      if (!(width > targetDimensions.width && height > targetDimensions.height)) continue;
      scheduled.push({
        ...effect,
        params: { width: targetDimensions.width, height: targetDimensions.height },
      });
      width = targetDimensions.width;
      height = targetDimensions.height;
      continue;
    }
    const scale = effect.upscaleFactor ?? 1;
    if (!effect.alwaysApply && scale > 1
      && !(targetDimensions.width / width > 1.2 && targetDimensions.height / height > 1.2)) {
      continue;
    }
    scheduled.push(effect);
    width *= scale;
    height *= scale;
  }

  return { effects: scheduled, finalDimensions: { width, height } };
}

export function scheduledEffectPipelineKey(
  effects: readonly EnhancementEffect[],
  sourceDimensions: Dimensions,
  targetDimensions: Dimensions,
): string {
  const sourceHeight = Math.max(1, sourceDimensions.height);
  return scheduleEffectsForTarget(effects, sourceDimensions, targetDimensions)
    .effects
    .map(effect => effectPipelineKey(effect, sourceHeight))
    .join('|');
}
