import type { Dimensions, EnhancementEffect } from '../types';
import { scheduledEffectPipelineKey } from '../shared/effect-scheduling';

export interface RendererConfigState {
  effects: EnhancementEffect[];
  targetDimensions: Dimensions;
  frameGenerationEnabled: boolean;
  pipelineEffectKey: string;
}

export interface RendererConfigNext {
  effects: EnhancementEffect[];
  targetDimensions: Dimensions;
  frameGenerationEnabled: boolean;
}

export interface RendererConfigDiff {
  isUnchanged: boolean;
  needsPipelineRebuild: boolean;
  frameGenerationChanged: boolean;
  nextPipelineEffectKey: string;
}

export function diffRendererConfig(
  current: RendererConfigState,
  next: RendererConfigNext,
  sourceDimensions: Dimensions,
): RendererConfigDiff {
  const nextPipelineEffectKey = scheduledEffectPipelineKey(
    next.effects,
    sourceDimensions,
    next.targetDimensions,
  );

  const pipelineChanged = nextPipelineEffectKey !== current.pipelineEffectKey;
  const dimensionsChanged = current.targetDimensions.width !== next.targetDimensions.width
    || current.targetDimensions.height !== next.targetDimensions.height;
  const frameGenerationChanged = current.frameGenerationEnabled !== next.frameGenerationEnabled;

  return {
    isUnchanged: !pipelineChanged && !dimensionsChanged && !frameGenerationChanged,
    needsPipelineRebuild: pipelineChanged,
    frameGenerationChanged,
    nextPipelineEffectKey,
  };
}