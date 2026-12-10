import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { REALESRGAN_PIXELS_WASM_CHUNK } from '../src/shared/realesrgan-models';

const repoRoot = resolve(__dirname, '..');
const config = readFileSync(resolve(repoRoot, 'webpack.config.js'), 'utf8');

describe('runtime asset paths are pinned to webpack CopyPlugin entries', () => {
  it('the WASM-SIMD compose chunk constant matches the copy target', () => {
    expect(config).toContain(`to: '${REALESRGAN_PIXELS_WASM_CHUNK}'`);
  });

  it('the model assets the registry resolves are copied explicitly, not as a whole directory', () => {
    expect(config).toContain('modelCopyPatterns');
    expect(config).toContain('models/realesrgan/${file}');
    expect(config).not.toContain("{ from: 'models', to: 'models'");
  });
});
