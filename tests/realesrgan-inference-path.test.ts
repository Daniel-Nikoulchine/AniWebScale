import { describe, expect, it } from 'vitest';
import {
  planInferenceInput,
  selectRunnerPath,
  type InferenceInputCaps,
} from '../src/shared/realesrgan-inference-path';

const allCaps: InferenceInputCaps = {
  hasRunner: true,
  hasModelUrl: true,
  rgbaCapable: true,
  workerRgba: false,
  readbackRgba8: true,
  primed: true,
};

describe('planInferenceInput', () => {
  it('plans tight RGBA only when every condition holds', () => {
    expect(planInferenceInput(allCaps)).toBe('tight-rgba');
  });

  it('falls back to planar when any single native condition drops', () => {
    const keys: (keyof InferenceInputCaps)[] = [
      'hasRunner', 'hasModelUrl', 'rgbaCapable', 'readbackRgba8', 'primed',
    ];
    for (const key of keys) {
      expect(planInferenceInput({ ...allCaps, [key]: false })).toBe('planar');
    }
  });

  it('plans worker RGBA independent of the native RGBA conditions', () => {
    expect(planInferenceInput({
      hasRunner: true,
      hasModelUrl: true,
      rgbaCapable: false,
      workerRgba: true,
      readbackRgba8: false,
      primed: false,
    })).toBe('worker-rgba');
    expect(planInferenceInput({
      ...allCaps, workerRgba: true, hasRunner: false,
    })).toBe('planar');
  });
});

describe('selectRunnerPath', () => {
  const runner = { runFrame: async () => undefined };
  const modelUrl = 'models/realesrgan/x4plus-anime.onnx';
  const rgba = new Uint8Array(4);
  const planar = new Float32Array(3);

  it('serves tight RGBA to a bound runner first', () => {
    const path = selectRunnerPath({ runner, modelUrl, rgba, planar });
    expect(path).toEqual({ kind: 'runner-rgba', modelUrl, rgba });
  });

  it('serves RGBA to the worker lane when workerRgba is set', () => {
    const path = selectRunnerPath({ runner, modelUrl, rgba, planar, workerRgba: true });
    expect(path).toEqual({ kind: 'worker-rgba', modelUrl, rgba });
  });

  it('serves planar to a bound runner without RGBA input', () => {
    const path = selectRunnerPath({ runner, modelUrl, rgba: null, planar });
    expect(path).toEqual({ kind: 'runner-planar', modelUrl, planar });
  });

  it('reports none (runner side) when a bound runner has no input', () => {
    expect(selectRunnerPath({ runner, modelUrl, rgba: null, planar: null }))
      .toEqual({ kind: 'none', hasRunnerBinding: true });
  });

  it('treats a runner without model URL as no binding', () => {
    expect(selectRunnerPath({ runner, modelUrl: null, rgba: null, planar }))
      .toEqual({ kind: 'none', hasRunnerBinding: false });
  });

  it('reports none without a binding even with planar input', () => {
    const path = selectRunnerPath({ runner: null, modelUrl: null, rgba, planar });
    expect(path).toEqual({ kind: 'none', hasRunnerBinding: false });
  });

  it('reports none with neither binding nor planar input', () => {
    expect(selectRunnerPath({ runner: null, modelUrl: null, rgba: null, planar: null }))
      .toEqual({ kind: 'none', hasRunnerBinding: false });
  });
});
