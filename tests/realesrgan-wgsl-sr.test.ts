import { describe, expect, it } from 'vitest';
import {
  WGSL_SR_LAYERS,
  WGSL_SR_PARAM_F32_COUNT,
  WGSL_SR_WEIGHT_F16_COUNT,
} from '../src/shared/generated-wgsl-sr';

describe('WGSL SR generated metadata', () => {
  it('describes the exported AnimeVideo x4 graph', () => {
    expect(WGSL_SR_LAYERS).toHaveLength(18);
    expect(WGSL_SR_LAYERS[0]).toMatchObject({ cin: 3, cout: 64, weightOffset: 0, biasOffset: 0, slopeOffset: 64 });
    expect(WGSL_SR_LAYERS[17]).toMatchObject({ cin: 64, cout: 48, slopeOffset: -1 });
    for (const layer of WGSL_SR_LAYERS.slice(1)) {
      expect(layer.cin).toBe(64);
    }
  });

  it('keeps weight and param offsets contiguous and inside the totals', () => {
    let weightCursor = 0;
    let paramCursor = 0;
    for (const layer of WGSL_SR_LAYERS) {
      expect(layer.weightOffset).toBe(weightCursor);
      const cinGroups = Math.ceil(layer.cin / 4);
      weightCursor += (layer.cout / 4) * cinGroups * 9 * 16;
      expect(layer.biasOffset).toBe(paramCursor);
      paramCursor += layer.cout;
      if (layer.slopeOffset >= 0) {
        expect(layer.slopeOffset).toBe(paramCursor);
        paramCursor += layer.cout;
      }
    }
    expect(weightCursor).toBe(WGSL_SR_WEIGHT_F16_COUNT);
    expect(paramCursor).toBe(WGSL_SR_PARAM_F32_COUNT);
  });
});
