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

if (!registry.classToModelFile || typeof registry.classToModelFile !== 'object') {
  fail('registry misses object "classToModelFile"');
}

const modelDir = join(repoRoot, 'models', 'realesrgan');
const sourceFiles = new Set(Object.values(registry.classToModelFile ?? {}));
for (const file of sourceFiles) {
  if (!existsSync(join(modelDir, file))) fail(`source asset missing: models/realesrgan/${file}`);
}

const manifest = JSON.parse(readFileSync(join(repoRoot, 'manifest.json'), 'utf8'));
const warResources = (manifest.web_accessible_resources ?? []).flatMap(entry => entry.resources ?? []);
for (const pattern of ['models/realesrgan/*', 'chunks/*.js', 'chunks/*.wasm']) {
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
  `check-realesrgan-assets: ${sourceFiles.size} source asset(s), build coverage OK.`,
);
