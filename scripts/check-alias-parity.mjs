#!/usr/bin/env node
import path from 'node:path';
import { GENERATED_ALIASES } from './webpack-aliases.cjs';

const EXPECTED = {
  'anime4k-webgpu/core': 'anime4k-webgpu/core.js',
  'anime4k-webgpu/common': 'anime4k-webgpu/common.js',
  'anime4k-webgpu/quality-m': 'anime4k-webgpu/quality-m.js',
  'anime4k-webgpu/quality-m-cnn': 'anime4k-webgpu/quality-m-cnn.js',
  'anime4k-webgpu/quality-m-soft': 'anime4k-webgpu/quality-m-soft.js',
  'anime4k-webgpu/quality-m-x2': 'anime4k-webgpu/quality-m-x2.js',
  'anime4k-webgpu/cnn-vl': 'anime4k-webgpu/cnn-vl.js',
  'anime4k-webgpu/cnn-soft-vl': 'anime4k-webgpu/cnn-soft-vl.js',
  'anime4k-webgpu/cnnx2-vl': 'anime4k-webgpu/cnnx2-vl.js',
  'anime4k-webgpu/denoise-cnnx2-vl': 'anime4k-webgpu/denoise-cnnx2-vl.js',
  'anime4k-webgpu/cnn-ul': 'anime4k-webgpu/cnn-ul.js',
  'anime4k-webgpu/cnnx2-ul': 'anime4k-webgpu/cnnx2-ul.js',
  'anime4k-model/cnn-soft-ul': 'anime4k-models/cnn-soft-ul.js',
  'anime4k-model/denoise-cnn-x2-m': 'anime4k-models/denoise-cnn-x2-m.js',
  'anime4k-model/denoise-cnn-x2-ul': 'anime4k-models/denoise-cnn-x2-ul.js',
};

const problems = [];
const actualKeys = Object.keys(GENERATED_ALIASES);
const expectedKeys = Object.keys(EXPECTED);
for (const key of expectedKeys) {
  if (!(key in GENERATED_ALIASES)) problems.push(`alias map is missing ${key}`);
}
for (const key of actualKeys) {
  if (!(key in EXPECTED)) problems.push(`alias map has unexpected ${key}`);
}
const generatedRoot = path.resolve(import.meta.dirname, '..', '.generated');
for (const [key, relative] of Object.entries(EXPECTED)) {
  const target = GENERATED_ALIASES[key];
  if (!target) continue;
  const expectedTarget = path.join(generatedRoot, relative);
  if (target !== expectedTarget) {
    problems.push(`${key} points at ${target}, expected ${expectedTarget}`);
  }
}
if (problems.length > 0) {
  console.error('Alias parity failed:');
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}
console.log(`alias parity OK: ${expectedKeys.length} generated aliases match the generator bundle lists`);
