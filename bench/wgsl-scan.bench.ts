import './setup-worker-stub';
import { existsSync, readFileSync } from 'node:fs';
import { describe } from 'vitest';
import { bench } from './bench-profile';
import { GENERATED_KERNELS } from '../src/shared/generated-kernels';
import { clampTextureLoadCoordinates } from '../src/shared/wgsl/scan';

const generatedSourcePath = 'src/shared/generated-kernels.ts';
const generatedSource = readFileSync(generatedSourcePath, 'utf8');
const vendorFile = ['cnn-vl.js', 'quality-vl.js']
  .map(name => `.generated/anime4k-webgpu/${name}`)
  .find(path => existsSync(path));
if (!vendorFile) throw new Error('no generated vendor shader bundle present');
const vendorShaders = [
  ...readFileSync(vendorFile, 'utf8').matchAll(/"([^"\\]*(?:\\.[^"\\]*)*)"/g),
]
  .map(match => JSON.parse(`"${match[1]}"`) as string)
  .filter(code => /@(?:group|compute|fragment|vertex)\b/.test(code));
const kernels = Object.values(GENERATED_KERNELS).flatMap(set => Object.values(set));

describe('WGSL texture-load clamp scan', () => {
  bench(`all ${kernels.length} generated kernels (${(generatedSource.length / 1024).toFixed(0)} KB source)`, () => {
    for (const kernel of kernels) clampTextureLoadCoordinates(kernel);
  });
  bench(`all ${vendorShaders.length} vendor shaders`, () => {
    for (const shader of vendorShaders) clampTextureLoadCoordinates(shader);
  });
});
