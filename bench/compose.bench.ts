import './setup-worker-stub';
import { describe } from 'vitest';
import { bench } from './bench-profile';
import {
  composeTileResults,
  featherRamp,
  type InferredTile,
  type TiledInferenceResult,
} from '../src/shared/realesrgan-tensor';
import { composeTilesToRgba8, stackTilesToBatch, splitBatchedOutput, downscaleRgba8Box, unpackRgbaToTileBatch } from '../src/worker/realesrgan-inference-worker.js';
import { buildComposeBuffers } from '../src/core/realesrgan-compose';
import { planReadback, unpackReadback, unpackReadbackToPlanarRgb } from '../src/shared/realesrgan-readback';
import { RealEsrganBufferPool } from '../src/shared/realesrgan-buffer-pool';

function makeTileRgb(tileW: number, tileH: number, seed: number): Float32Array {
  const upW = tileW * 4;
  const upH = tileH * 4;
  const a = new Float32Array(3 * upW * upH);
  for (let i = 0; i < a.length; i++) a[i] = ((i * 17 + seed) % 256) / 255;
  return a;
}

function makePlanarInput(w: number, h: number): Float32Array {
  const p = new Float32Array(3 * w * h);
  for (let i = 0; i < p.length; i++) p[i] = (i % 256) / 255;
  return p;
}

function buildTiledResult(tileCount: number, tileW: number, tileH: number): TiledInferenceResult {
  const cols = Math.ceil(Math.sqrt(tileCount));
  const rows = Math.ceil(tileCount / cols);
  const srcW = cols * tileW;
  const srcH = rows * tileH;
  const tiles: InferredTile[] = [];
  let idx = 0;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      if (idx >= tileCount) break;
      tiles.push({
        x: c * tileW,
        y: r * tileH,
        width: tileW,
        height: tileH,
        rgb: makeTileRgb(tileW, tileH, idx * 101),
      });
      idx++;
    }
  }
  const featherWindow = 48;
  return { tiles, featherWindow, outWidth: srcW * 4, outHeight: srcH * 4 };
}

function buildWorkerTiles(tileCount: number, tileW: number, tileH: number) {
  const r = buildTiledResult(tileCount, tileW, tileH);
  return r.tiles.map(t => ({ x: t.x, y: t.y, width: t.width, height: t.height, rgb: t.rgb }));
}

const tiled1 = buildTiledResult(1, 64, 64);
const tiled4 = buildTiledResult(4, 64, 64);
const tiled9 = buildTiledResult(9, 64, 64);
const workerTiles1 = buildWorkerTiles(1, 64, 64);
const workerTiles4 = buildWorkerTiles(4, 64, 64);
const workerTiles9 = buildWorkerTiles(9, 64, 64);

const tiled2x256 = buildTiledResult(2, 256, 256);

const planar720 = makePlanarInput(1280, 720);
const tiles720_512 = (() => {
  const tiles = [];
  const overlap = 24;
  const maxTile = 512;
  const xs = [0, 512 - overlap, 1280 - 512];
  const ys = [0, 512 - overlap, 720 - 512];
  const uniqXs = [...new Set(xs)].filter(x => x >= 0 && x + maxTile <= 1280);
  const uniqYs = [...new Set(ys)].filter(y => y >= 0 && y + maxTile <= 720);
  for (const y of uniqYs) for (const x of uniqXs) tiles.push({ x, y, width: 512, height: 512 });
  return tiles;
})();

const readback640Plan = planReadback(640, 360, 'rgba8unorm');
const padded640 = new Uint8Array(readback640Plan.byteLength);
for (let i = 0; i < padded640.length; i++) padded640[i] = (i * 31) & 0xff;
const readback720Plan = planReadback(1280, 720, 'rgba8unorm');
const padded720 = new Uint8Array(readback720Plan.byteLength);
for (let i = 0; i < padded720.length; i++) padded720[i] = (i * 31) & 0xff;
const pooledOut640 = new Uint8Array(640 * 360 * 4);
const pooledOut720 = new Uint8Array(1280 * 720 * 4);

const pool = new RealEsrganBufferPool(2);

const planar360 = makePlanarInput(640, 360);
const fullFrameTile360 = [{ x: 0, y: 0, width: 640, height: 360 }];

describe('stackTilesToBatch', () => {
  const pooledBatch = new Float32Array(tiles720_512.length * 3 * 512 * 512);
  bench('1280x720 6 tiles 512x512', () => {
    stackTilesToBatch(planar720, 1280, 720, tiles720_512);
  });
  bench('1280x720 6 tiles 512x512 pooled out', () => {
    stackTilesToBatch(planar720, 1280, 720, tiles720_512, pooledBatch);
  });
  bench('640x360 1 tile 640x360 (single batch)', () => {
    stackTilesToBatch(planar360, 640, 360, fullFrameTile360);
  });
});

describe('splitBatchedOutput', () => {
  const batched = new Float32Array(6 * 3 * 512 * 4 * 512 * 4);
  bench('split 6 tiles 512', () => {
    splitBatchedOutput(batched, tiles720_512);
  });
});

describe('buildComposeBuffers (GPU compose prep)', () => {
  bench('1 tile 64x64 -> 256x256', () => {
    buildComposeBuffers(workerTiles1, 48);
  });
  bench('4 tiles 64x64', () => {
    buildComposeBuffers(workerTiles4, 48);
  });
  bench('9 tiles 64x64', () => {
    buildComposeBuffers(workerTiles9, 48);
  });
});

describe('composeTileResults (CPU feather, shared)', () => {
  bench('1 tile 64x64 -> 256x256', () => {
    composeTileResults(tiled1);
  });
  bench('4 tiles 64x64 -> 512x512 (262k pixels)', () => {
    composeTileResults(tiled4);
  });
  bench('9 tiles 64x64 -> 768x768 (589k pixels)', () => {
    composeTileResults(tiled9);
  });
  bench('4 tiles with pooled buffers 64x64', () => {
    const outPixels = tiled4.outWidth * tiled4.outHeight;
    const acc = new Float32Array(3 * outPixels);
    const w = new Float32Array(outPixels);
    composeTileResults(tiled4, acc, w);
  });
  bench('2 tiles 256x256 -> 1024x512 (heavier)', () => {
    composeTileResults(tiled2x256);
  });
});

describe('composeTilesToRgba8 (worker CPU path)', () => {
  bench('1 tile 64x64', () => {
    composeTilesToRgba8(workerTiles1, tiled1.outWidth, tiled1.outHeight, 48);
  });
  bench('4 tiles 64x64', () => {
    composeTilesToRgba8(workerTiles4, tiled4.outWidth, tiled4.outHeight, 48);
  });
  bench('9 tiles 64x64', () => {
    composeTilesToRgba8(workerTiles9, tiled9.outWidth, tiled9.outHeight, 48);
  });
});

describe('readback — plan / unpack', () => {
  bench('planReadback 640x360 rgba8', () => {
    planReadback(640, 360, 'rgba8unorm');
  });
  bench('planReadback 1920x1080 rgba16float', () => {
    planReadback(1920, 1080, 'rgba16float');
  });
  bench('unpackReadback 640x360 rgba8', () => {
    unpackReadback(padded640, 640, 360, 'rgba8unorm');
  });
  bench('unpackReadback 640x360 rgba8 -> pooled out (drain path)', () => {
    unpackReadback(padded640, 640, 360, 'rgba8unorm', pooledOut640);
  });
  bench('unpackReadback 1280x720 rgba8 -> pooled out (drain path)', () => {
    unpackReadback(padded720, 1280, 720, 'rgba8unorm', pooledOut720);
  });
  bench('unpackReadbackToPlanarRgb 640x360 fused', () => {
    unpackReadbackToPlanarRgb(padded640, 640, 360, 'rgba8unorm');
  });
});

describe('featherRamp (reused in compose inner loop)', () => {
  bench('2048 window 48', () => { void featherRamp(2048, 48); });
  bench('1024 window 48', () => { void featherRamp(1024, 48); });
});

describe('downscaleRgba8Box (worker JS path)', () => {
  const src = new Uint8Array(2560 * 1440 * 4);
  for (let i = 0; i < src.length; i += 1) src[i] = (i * 13) & 0xff;
  bench('pow2 2560x1440 -> 1280x720', () => {
    downscaleRgba8Box(src, 2560, 1440, 1280, 720);
  }, { time: 400, warmupTime: 150, iterations: 5 });
  bench('general 2560x1440 -> 1920x1080', () => {
    downscaleRgba8Box(src, 2560, 1440, 1920, 1080);
  }, { time: 400, warmupTime: 150, iterations: 5 });
});

describe('unpack + stack fusion (worker RGBA input)', () => {
  const pooledBatch720 = new Float32Array(tiles720_512.length * 3 * 512 * 512);
  bench('old: unpack planar + stack 1280x720 6 tiles', () => {
    const planar = unpackReadbackToPlanarRgb(padded720, 1280, 720, 'rgba8unorm');
    stackTilesToBatch(planar.data, 1280, 720, tiles720_512);
  });
  bench('fused: unpack tight + unpackRgbaToTileBatch 1280x720 6 tiles', () => {
    const tight = unpackReadback(padded720, 1280, 720, 'rgba8unorm', new Uint8Array(1280 * 720 * 4));
    unpackRgbaToTileBatch(tight, 1280, 720, tiles720_512, pooledBatch720);
  });
});

describe('RealEsrganBufferPool', () => {
  bench('acquire/release 1MB hit', () => {
    const b = pool.acquire(1024 * 1024);
    pool.release(b);
  });
  bench('acquire 1MB miss (new ArrayBuffer)', () => {
    const p = new RealEsrganBufferPool(0);
    p.acquire(1024 * 1024);
  });
  bench('acquire/release 100MB accumulator (1080p 4x)', () => {
    const bytes = 3 * 7680 * 4320 * 4;
    const b = pool.acquire(bytes);
    pool.release(b);
  });
});
