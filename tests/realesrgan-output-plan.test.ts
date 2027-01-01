import { describe, expect, it } from 'vitest';
import { planRealEsrganOutput } from '../src/core/realesrgan-pipeline-setup';

const size = (kind: 'native' | 'wgpu', width: number, height: number) => {
  const plan = planRealEsrganOutput(kind, 1920, 1080, { width, height });
  return [plan.outputWidth, plan.outputHeight, plan.transportTargetWidth, plan.transportTargetHeight];
};

describe('planRealEsrganOutput', () => {
  it('follows the target with the native runner', () => {
    expect(size('native', 1280, 720)).toEqual([1280, 720, 1280, 720]);
    expect(size('native', 3840, 2160)).toEqual([3840, 2160, 3840, 2160]);
  });

  it('keeps the source aspect ratio inside the target', () => {
    expect(size('native', 1280, 360)).toEqual([640, 360, 640, 360]);
  });

  it('uses the full output for large targets and for WebGPU', () => {
    expect(size('native', 7680, 4320)).toEqual([7680, 4320, 0, 0]);
    expect(size('wgpu', 1280, 720)).toEqual([7680, 4320, 0, 0]);
  });
});
