#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const WORKER = join(repoRoot, 'src', 'worker', 'realesrgan-inference-worker.ts');

const BLOCKS = [
  {
    name: 'tile geometry',
    source: join(repoRoot, 'src', 'shared', 'realesrgan-tile-geometry.ts'),
    srcBegin: "export const tileGeometryBegin = 'tile-geometry-begin';",
    srcEnd: "export const tileGeometryEnd = 'tile-geometry-end';",
    genBegin: "export const generatedTileGeometryBegin = 'generated-tile-geometry-begin';",
    genEnd: "export const generatedTileGeometryEnd = 'generated-tile-geometry-end';",
  },
  {
    name: 'ort shape pinning',
    source: join(repoRoot, 'src', 'shared', 'realesrgan-ort-shape-pinning.ts'),
    srcBegin: "export const ortShapePinningBegin = 'ort-shape-pinning-begin';",
    srcEnd: "export const ortShapePinningEnd = 'ort-shape-pinning-end';",
    genBegin: "export const generatedOrtShapePinningBegin = 'generated-ort-shape-pinning-begin';",
    genEnd: "export const generatedOrtShapePinningEnd = 'generated-ort-shape-pinning-end';",
  },
  {
    name: 'pixel helpers',
    source: join(repoRoot, 'src', 'shared', 'realesrgan-pixels.ts'),
    srcBegin: "export const pixelsBegin = 'pixels-begin';",
    srcEnd: "export const pixelsEnd = 'pixels-end';",
    genBegin: "export const generatedPixelsBegin = 'generated-pixels-begin';",
    genEnd: "export const generatedPixelsEnd = 'generated-pixels-end';",
  },
  {
    name: 'compose kernels',
    source: join(repoRoot, 'src', 'shared', 'realesrgan-compose-kernels.ts'),
    srcBegin: "export const composeKernelsBegin = 'compose-kernels-begin';",
    srcEnd: "export const composeKernelsEnd = 'compose-kernels-end';",
    genBegin: "export const generatedComposeKernelsBegin = 'generated-compose-kernels-begin';",
    genEnd: "export const generatedComposeKernelsEnd = 'generated-compose-kernels-end';",
  },
];

function extractMarked(text, begin, end, label) {
  const start = text.indexOf(begin);
  const stop = text.indexOf(end);
  if (start === -1 || stop === -1 || stop < start) {
    throw new Error(`generate-worker-tiling: markers missing in ${label}`);
  }
  return text.slice(start + begin.length, stop);
}

function buildGeneratedInner(block) {
  const body = extractMarked(readFileSync(block.source, 'utf8'), block.srcBegin, block.srcEnd, block.source);
  return body.replace(/\n{3,}/g, '\n\n').replace(/^\n/, '').replace(/\s+$/, '');
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const worker = readFileSync(WORKER, 'utf8');
  let next = worker;
  let drifted = false;
  for (const block of BLOCKS) {
    const wantedInner = buildGeneratedInner(block);
    const wanted = [block.genBegin, wantedInner, block.genEnd].join('\n');
    let current;
    try {
      current = extractMarked(worker, block.genBegin, block.genEnd, `worker file (${block.name})`);
    } catch {
      current = null;
    }
    const fresh = current !== null && current.trim() === wantedInner.trim();
    if (args.has('--check')) {
      if (!fresh) {
        console.error(`generate-worker-tiling: worker copy of ${block.name} drifts from ${block.source} (run without --check to refresh)`);
        drifted = true;
      } else {
        console.log(`generate-worker-tiling: worker copy of ${block.name} matches the canonical source.`);
      }
      continue;
    }
    if (fresh && !args.has('--force')) {
      console.log(`generate-worker-tiling: worker copy of ${block.name} is fresh, nothing to do.`);
      continue;
    }
    if (current === null) {
      throw new Error(`generate-worker-tiling: generation markers missing in worker file (${block.name})`);
    }
    const start = next.indexOf(block.genBegin);
    const stop = next.indexOf(block.genEnd);
    next = next.slice(0, start) + wanted + next.slice(stop + block.genEnd.length);
    console.log(`generate-worker-tiling: worker copy of ${block.name} refreshed.`);
  }
  if (args.has('--check')) {
    if (drifted) process.exit(1);
    return;
  }
  writeFileSync(WORKER, next);
}

await main();
