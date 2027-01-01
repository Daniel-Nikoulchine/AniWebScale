import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { minifyWGSL } from './wgsl-minify.mjs';

const checkOnly = process.argv.includes('--check');
const outputDirectory = path.resolve('.generated/anime4k-models');
const definition = {
  path: path.resolve('src/shared/generated-kernels.ts'),
  marker: 'export const GENERATED_KERNELS = ',
  names: {
    CNNSoftUL: 'cnn-soft-ul',
    DenoiseCNNx2M: 'denoise-cnn-x2-m',
    DenoiseCNNx2UL: 'denoise-cnn-x2-ul',
  },
};
const softOutputPath = path.resolve('src/shared/generated-soft-output.ts');

function extractJsonObject(source, marker, sourcePath) {
  const markerIndex = source.indexOf(marker);
  if (markerIndex === -1) {
    throw new Error(`Could not find ${JSON.stringify(marker)} in ${sourcePath}.`);
  }
  const start = source.indexOf('{', markerIndex + marker.length);
  if (start === -1) throw new Error(`No object literal after ${JSON.stringify(marker)} in ${sourcePath}.`);
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < source.length; i += 1) {
    const char = source[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') { inString = true; continue; }
    if (char === '{' || char === '[') depth += 1;
    else if (char === '}' || char === ']') {
      depth -= 1;
      if (depth === 0) return JSON.parse(source.slice(start, i + 1));
    }
  }
  throw new Error(`Unterminated object literal after ${JSON.stringify(marker)} in ${sourcePath}.`);
}

function parseSoftOutput(source, sourcePath) {
  const marker = 'export const CNN_SOFT_UL_OUTPUT = ';
  const markerIndex = source.indexOf(marker);
  if (markerIndex === -1) throw new Error(`Could not find CNN_SOFT_UL_OUTPUT in ${sourcePath}.`);
  const literalStart = source.indexOf('"', markerIndex + marker.length);
  if (literalStart === -1) throw new Error(`No string literal for CNN_SOFT_UL_OUTPUT in ${sourcePath}.`);
  let escaped = false;
  for (let i = literalStart + 1; i < source.length; i += 1) {
    const char = source[i];
    if (escaped) { escaped = false; continue; }
    if (char === '\\') { escaped = true; continue; }
    if (char === '"') return JSON.parse(source.slice(literalStart, i + 1));
  }
  throw new Error(`Unterminated string literal for CNN_SOFT_UL_OUTPUT in ${sourcePath}.`);
}

function expectedShards() {
  const values = extractJsonObject(fs.readFileSync(definition.path, 'utf8'), definition.marker, definition.path);
  const softOutput = minifyWGSL(parseSoftOutput(fs.readFileSync(softOutputPath, 'utf8'), softOutputPath));
  const shards = [];
  for (const [name, filename] of Object.entries(definition.names)) {
    if (!values[name]) throw new Error(`Generated model ${name} is missing from ${definition.path}.`);
    const kernels = Object.fromEntries(
      Object.entries(values[name]).map(([key, shader]) => [key, minifyWGSL(shader)]),
    );
    const payload = name === 'CNNSoftUL' ? { kernels, softOutput } : { kernels };
    shards.push({
      filename,
      generated: `/* Generated model shard. Do not edit. */\nexport default ${JSON.stringify(payload)};\n`,
    });
  }
  return shards;
}

const shards = expectedShards();
let changed = false;
for (const { filename, generated } of shards) {
  const outputPath = path.join(outputDirectory, `${filename}.js`);
  const current = fs.existsSync(outputPath) ? fs.readFileSync(outputPath, 'utf8') : null;
  if (current === generated) continue;
  if (checkOnly && current === null) {
    console.warn(`anime4k models: ${filename} is a git-ignored build output not present in this checkout, skipping freshness check.`);
    continue;
  }
  if (checkOnly) {
    throw new Error(`Generated model shard ${filename} is out of date. Run npm run generate:model-shards.`);
  }
  fs.mkdirSync(outputDirectory, { recursive: true });
  fs.writeFileSync(outputPath, generated);
  changed = true;
}

console.log(`anime4k models: ${changed ? 'updated' : 'verified'} 3 lazy-load shards`);
