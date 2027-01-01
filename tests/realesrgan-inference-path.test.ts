import { describe, expect, it } from 'vitest';
import {
  planInferenceInput,
  type InferenceInputCaps,
} from '../src/shared/realesrgan-inference-path';

const allCaps: InferenceInputCaps = {
  hasRunner: true,
  rgbaCapable: true,
};

describe('planInferenceInput', () => {
  it('plans tight RGBA when the runner accepts RGBA', () => {
    expect(planInferenceInput(allCaps)).toBe('tight-rgba');
  });

  it('falls back to planar when runner or RGBA support is missing', () => {
    const keys: (keyof InferenceInputCaps)[] = ['hasRunner', 'rgbaCapable'];
    for (const key of keys) {
      expect(planInferenceInput({ ...allCaps, [key]: false })).toBe('planar');
    }
  });
});
