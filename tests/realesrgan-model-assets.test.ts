import { describe, expect, it } from 'vitest';
import { loadRealEsrganModelAssets } from '../src/core/realesrgan-model-assets';

const CLASS = 'RealEsrganX4';
const BASE_FILE = 'RealESR-AnimeVideo-v3_x4.onnx';

describe('loadRealEsrganModelAssets', () => {
  it('throws for an unknown class', async () => {
    await expect(loadRealEsrganModelAssets('NotAClass', { resolveUrl: p => p }))
      .rejects.toThrow('Unknown RealESRGAN pipeline class');
  });

  it('indexes only verified static shapes and picks by exact shape', async () => {
    const verified: string[] = [];
    const assets = await loadRealEsrganModelAssets(CLASS, {
      resolveUrl: path => `ext://${path}`,
      verifyAsset: async url => {
        verified.push(url);
        return url.endsWith('static-480x853.onnx');
      },
    });
    expect(assets.dynamicUrl).toBe(`ext://models/realesrgan/${BASE_FILE}`);
    expect(assets.urlForShape(853, 480)).toBe('ext://models/realesrgan/RealESR-AnimeVideo-v3_x4.static-480x853.onnx');
    expect(assets.urlForShape(640, 480)).toBe(assets.dynamicUrl);
    expect(verified.filter(url => url.includes('static-')).length).toBe(4);
  });

  it('pairs the fp16 dynamic model with dynamic shapes only', async () => {
    const assets = await loadRealEsrganModelAssets(CLASS, {
      resolveUrl: path => `ext://${path}`,
      verifyAsset: async url => url.endsWith('static-480x853.onnx'),
    });
    expect(assets.fp16UrlForShape(640, 480)).toBe('ext://models/realesrgan/RealESR-AnimeVideo-v3_x4.fp16.onnx');
    expect(assets.fp16UrlForShape(853, 480)).toBeNull();
  });

  it('honors the model-file override only in E2E builds', async () => {
    const assets = await loadRealEsrganModelAssets(CLASS, {
      resolveUrl: path => `ext://${path}`,
      verifyAsset: async () => true,
      readStorageKey: async key => (key === 'e2eModelFile' ? 'override.onnx' : undefined),
    });
    if (__ANIME4K_E2E__) {
      expect(assets.dynamicUrl).toBe('ext://models/realesrgan/override.onnx');
      expect(assets.urlForShape(853, 480)).toBe('ext://models/realesrgan/override.onnx');
    } else {
      expect(assets.dynamicUrl).toBe('ext://models/realesrgan/RealESR-AnimeVideo-v3_x4.onnx');
      expect(assets.urlForShape(853, 480)).toBe('ext://models/realesrgan/RealESR-AnimeVideo-v3_x4.static-480x853.onnx');
    }
  });
});
