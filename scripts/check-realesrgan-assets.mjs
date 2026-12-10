#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const failures = [];
const fail = (message) => {
  failures.push(message);
  console.error(`check-realesrgan-assets: FAIL ${message}`);
};

const registry = JSON.parse(
  readFileSync(join(repoRoot, 'src', 'shared', 'realesrgan-assets.json'), 'utf8'),
);

for (const key of ['classToModelFile', 'classToInt8ModelFile']) {
  if (!registry[key] || typeof registry[key] !== 'object') fail(`registry misses object "${key}"`);
}
if (!Array.isArray(registry.staticShapes) || registry.staticShapes.length === 0) {
  fail('registry staticShapes must be a non-empty array');
}
const staticFileName = (height, width) => `RealESR-AnimeVideo-v3_x4.static-${height}x${width}.onnx`;
for (const shape of registry.staticShapes ?? []) {
  if (!Number.isInteger(shape.width) || !Number.isInteger(shape.height) || typeof shape.file !== 'string') {
    fail(`static shape is not {width, height, file}: ${JSON.stringify(shape)}`);
    continue;
  }
  if (shape.file !== staticFileName(shape.height, shape.width)) {
    fail(`static shape file breaks the builder rule: ${shape.file}`);
  }
}

const modelDir = join(repoRoot, 'models', 'realesrgan');
const sourceFiles = new Set([
  ...Object.values(registry.classToModelFile ?? {}),
  ...Object.values(registry.classToInt8ModelFile ?? {}),
  ...Object.values(registry.classToFp16ModelFile ?? {}),
]);
for (const file of sourceFiles) {
  if (!existsSync(join(modelDir, file))) fail(`source asset missing: models/realesrgan/${file}`);
}

const manifest = JSON.parse(readFileSync(join(repoRoot, 'manifest.json'), 'utf8'));
const warResources = (manifest.web_accessible_resources ?? []).flatMap(entry => entry.resources ?? []);
for (const pattern of ['models/realesrgan/*', 'chunks/*.js', 'chunks/*.wasm', 'ort/*']) {
  if (!warResources.includes(pattern)) fail(`manifest web_accessible_resources misses "${pattern}"`);
}

let copyPatterns;
try {
  const { createRequire } = await import('node:module');
  const require = createRequire(import.meta.url);
  const configFactory = require(join(repoRoot, 'webpack.config.js'));
  const config = configFactory({}, { mode: 'production' });
  const plugins = Array.isArray(config) ? config.flatMap(c => c.plugins ?? []) : (config.plugins ?? []);
  const copyPlugin = plugins.find(p => p && p.constructor && /copy/i.test(p.constructor.name));
  copyPatterns = copyPlugin?.patterns?.map(p => p.from).filter(v => typeof v === 'string') ?? [];
} catch {
  const text = readFileSync(join(repoRoot, 'webpack.config.js'), 'utf8');
  const found = [...text.matchAll(/from:\s*'([^']+)'/g)].map(m => m[1]);
  copyPatterns = found;
}
const expectedCopyFroms = [
  'wasm/pixels.wasm',
  ...[...sourceFiles].map(file => `models/realesrgan/${file}`),
  'models/realesrgan/SOURCE_REVISION.json',
  'models/realesrgan/realesrgan-wgsl-weights.bin',
];
for (const from of expectedCopyFroms) {
  if (!copyPatterns.includes(from)) fail(`webpack copy rules miss from:"${from}"`);
}
for (const from of copyPatterns) {
  if (from.startsWith('models/') && !expectedCopyFroms.includes(from)) {
    fail(`webpack copy rules ship unregistered model asset from:"${from}"`);
  }
}

if (failures.length > 0) {
  console.error(`check-realesrgan-assets: ${failures.length} failure(s).`);
  process.exit(1);
}
console.log(
  `check-realesrgan-assets: ${sourceFiles.size} source assets, `
  + `${registry.staticShapes.length} static shapes, build coverage OK.`,
);
