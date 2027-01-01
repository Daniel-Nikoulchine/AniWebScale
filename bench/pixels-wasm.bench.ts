import './setup-worker-stub';
import { readFileSync, existsSync } from 'node:fs';
import { describe } from 'vitest';
import { bench } from './bench-profile';
import {
  __setPixelsModuleForTests,
  composePlanarTilesWasm,
  type PixelsWasmModule,
} from '../src/shared/pixels-wasm';
import { composeTileResults, type TiledInferenceResult } from '../src/shared/realesrgan-tensor';

interface PixelsModule extends PixelsWasmModule {
  compose_exec: (
    outW: number, outH: number, feather: number, ntiles: number, tileOutW: number, tileOutH: number,
  ) => void;
}

if (!existsSync('wasm/pixels.wasm')) {
  throw new Error('wasm/pixels.wasm is missing; run npm run generate:pixels-wasm before bench:js');
}

const pixels = (await WebAssembly.instantiate(readFileSync('wasm/pixels.wasm'), {}))
  .instance.exports as unknown as PixelsModule;
__setPixelsModuleForTests(pixels);

const width = 320;
const height = 288;
const tileWidth = 32;
const tileHeight = 24;
const outWidth = width * 4;
const outHeight = height * 4;

function makeTiled(seed: number): TiledInferenceResult {
  const tiles = [];
  let index = 0;
  for (let y = 0; y < height; y += tileHeight) {
    for (let x = 0; x < width; x += tileWidth) {
      const pixels = tileWidth * 4 * tileHeight * 4;
      const rgb = new Float32Array(3 * pixels);
      for (let i = 0; i < rgb.length; i += 1) rgb[i] = ((i * 17 + seed + index) % 256) / 255;
      tiles.push({ x, y, width: tileWidth, height: tileHeight, rgb });
      index += 1;
    }
  }
  return { tiles, featherWindow: 48, outWidth, outHeight };
}

const tiled = makeTiled(1);
const tiles = tiled.tiles;
const batch = new Float32Array(tiles.length * tiles[0]!.rgb.length);
for (const [index, tile] of tiles.entries()) batch.set(tile.rgb, index * tile.rgb.length);
const accumulator = new Float32Array(3 * outWidth * outHeight);

describe('compose 1280x1200 WASM SIMD', () => {
  bench('production composeTileResults (multi-tile)', () => {
    composeTileResults(tiled, accumulator);
  });

  bench('stage + tile descriptors only', () => {
    const batchOffset = pixels.stage_ptr(0, batch.byteLength);
    new Uint8Array(pixels.memory.buffer).set(
      new Uint8Array(batch.buffer, batch.byteOffset, batch.byteLength), batchOffset,
    );
    const descs = new Uint32Array(tiles.flatMap(tile => [tile.x * 4, tile.y * 4]));
    const descOffset = pixels.stage_ptr(1, descs.byteLength);
    new Uint8Array(pixels.memory.buffer).set(
      new Uint8Array(descs.buffer, descs.byteOffset, descs.byteLength), descOffset,
    );
  });

  bench('wasm kernel only (compose_planar_exec)', () => {
    composePlanarTilesWasm(pixels, tiles, outWidth, outHeight, tiled.featherWindow, accumulator);
  });

  bench('copy-out only (kernel result into pooled accumulator)', () => {
    composePlanarTilesWasm(pixels, tiles, outWidth, outHeight, tiled.featherWindow, accumulator);
  });
});
