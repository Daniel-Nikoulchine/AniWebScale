import { describe, expect, it } from 'vitest';
import { loadRealEsrganModelAssets } from '../src/core/realesrgan-model-assets';

const CLASS = 'RealEsrganX4';
const BASE_FILE = 'RealESR-AnimeVideo-v3_x4.onnx';

describe('loadRealEsrganModelAssets', () => {
  it('throws for an unknown class', () => {
    expect(() => loadRealEsrganModelAssets('NotAClass', { resolveUrl: p => p }))
      .toThrow('Unknown RealESRGAN pipeline class');
  });

  it('resolves the dynamic model url', () => {
    const assets = loadRealEsrganModelAssets(CLASS, {
      resolveUrl: path => `ext://${path}`,
    });
    expect(assets.dynamicUrl).toBe(`ext://models/realesrgan/${BASE_FILE}`);
  });
});
