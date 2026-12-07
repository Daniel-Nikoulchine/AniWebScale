import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { REALESRGAN_PIXELS_WASM_CHUNK } from '../src/shared/realesrgan-models';

const repoRoot = resolve(__dirname, '..');
const config = readFileSync(resolve(repoRoot, 'webpack.config.js'), 'utf8');

describe('runtime asset paths are pinned to webpack CopyPlugin entries', () => {
  it('the ORT bundle path the worker client resolves exists as a copy target', () => {
    expect(config).toContain("to: 'ort/ort.webgpu.min.mjs'");
    expect(config).toContain("to: 'ort/");
  });

  it('the WASM-SIMD compose chunk constant matches the copy target', () => {
    expect(config).toContain(`to: '${REALESRGAN_PIXELS_WASM_CHUNK}'`);
  });

  it('the inference worker ships via the chunk glob its client resolves', () => {
    expect(config).toContain("{ from: 'src/worker/*.js', to: 'chunks/[name][ext]' }");
    expect(existsSync(resolve(repoRoot, 'src/worker/realesrgan-inference-worker.js'))).toBe(true);
  });

  it('the model asset directory the Modell-Auswahl resolves is copied', () => {
    expect(config).toContain("{ from: 'models', to: 'models'");
  });

  it('the browser setup wasmPaths root matches the copied ort runtime', () => {
    expect(config).toContain("to: 'ort/");
  });
});
