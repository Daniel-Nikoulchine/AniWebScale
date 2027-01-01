import { describe, expect, it } from 'vitest';
import {
  planInferenceInput,
  selectRunnerPath,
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

describe('selectRunnerPath', () => {
  const runner = { runFrame: async () => undefined };
  const rgba = new Uint8Array(4);
  const planar = new Float32Array(3);

  it('serves tight RGBA to a bound runner first', () => {
    const path = selectRunnerPath({ runner, rgba, planar });
    expect(path).toEqual({ kind: 'runner-rgba', rgba });
  });

  it('serves planar to a bound runner without RGBA input', () => {
    const path = selectRunnerPath({ runner, rgba: null, planar });
    expect(path).toEqual({ kind: 'runner-planar', planar });
  });

  it('reports none (runner side) when a bound runner has no input', () => {
    expect(selectRunnerPath({ runner, rgba: null, planar: null }))
      .toEqual({ kind: 'none' });
  });

  it('reports none without a binding even with planar input', () => {
    const path = selectRunnerPath({ runner: null, rgba, planar });
    expect(path).toEqual({ kind: 'none' });
  });

  it('reports none with neither binding nor planar input', () => {
    expect(selectRunnerPath({ runner: null, rgba: null, planar: null }))
      .toEqual({ kind: 'none' });
  });
});
