import { describe, expect, it } from 'vitest';
import {
  planInferenceInput,
  type InferenceInputCaps,
} from '../src/shared/realesrgan-inference-path';

const allCaps: InferenceInputCaps = {
  hasRunner: true,
  rgbaCapable: true,
  primed: true,
};

describe('planInferenceInput', () => {
  it('plans tight RGBA only when every condition holds', () => {
    expect(planInferenceInput(allCaps)).toBe('tight-rgba');
  });

  it('falls back to planar when any single native condition drops', () => {
    const keys: (keyof InferenceInputCaps)[] = [
      'hasRunner', 'rgbaCapable', 'primed',
    ];
    for (const key of keys) {
      expect(planInferenceInput({ ...allCaps, [key]: false })).toBe('planar');
    }
  });
});
