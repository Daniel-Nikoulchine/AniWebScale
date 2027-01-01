import './setup-worker-stub';
import { readFileSync } from 'node:fs';
import { describe } from 'vitest';
import { bench } from './bench-profile';
import { planReadback, unpackReadback } from '../src/shared/realesrgan-readback';
import { composeRgbaTilesWasm, __setPixelsModuleForTests, type PixelsWasmModule } from '../src/shared/pixels-wasm';
import { composeTileResults, rgbPlanarToPaddedRgba, type TiledInferenceResult } from '../src/shared/realesrgan-tensor';

const pixels = (await WebAssembly.instantiate(readFileSync('wasm/pixels.wasm'), {}))
  .instance.exports as unknown as PixelsWasmModule & {
    compose_exec: (outW: number, outH: number, feather: number, ntiles: number, tileOutW: number, tileOutH: number) => void;
    compose_output_ptr: () => number;
    compose_output_len: () => number;
  };
__setPixelsModuleForTests(pixels);

const W = 1280;
const H = 720;
const plan = planReadback(W, H, 'rgba8unorm');
const padded = new Uint8Array(plan.byteLength);
for (let i = 0; i < padded.length; i += 13) padded[i] = (i * 7) & 255;
const out = new Uint8Array(W * H * 4);

function oldUnpackRows(source: Uint8Array, width: number, height: number, bytesPerRow: number, target: Uint8Array): void {
  const tightRowBytes = width * 4;
  for (let row = 0; row < height; row += 1) {
    const src = row * bytesPerRow;
    const dst = row * tightRowBytes;
    target.set(source.subarray(src, src + tightRowBytes), dst);
  }
}

function makeTiled(): TiledInferenceResult {
  const tileWidth = 128;
  const tileHeight = 128;
  const tiles = [];
  for (let y = 0; y < 2 * tileHeight; y += tileHeight) {
    for (let x = 0; x < 2 * tileWidth; x += tileWidth) {
      const rgb = new Float32Array(3 * tileWidth * 4 * tileHeight * 4);
      for (let i = 0; i < rgb.length; i += 1) rgb[i] = ((i * 17) % 256) / 255;
      tiles.push({ x, y, width: tileWidth, height: tileHeight, rgb });
    }
  }
  return { tiles, featherWindow: 48, outWidth: 2 * tileWidth * 4, outHeight: 2 * tileHeight * 4 };
}

const tiled = makeTiled();
const accumulator = new Float32Array(3 * tiled.outWidth * tiled.outHeight);
const rgbaOutput = new Uint8Array(tiled.outWidth * tiled.outHeight * 4);

describe('readback unpack 1280x720 padded rows', () => {
  bench('old subarray per row', () => { oldUnpackRows(padded, W, H, plan.bytesPerRow, out); });
  bench('new word copy', () => { unpackReadback(padded, W, H, 'rgba8unorm', out); });
});

describe('multi-tile compose to RGBA', () => {
  bench('old planar compose + pack', () => {
    composeTileResults(tiled, accumulator);
    rgbPlanarToPaddedRgba(accumulator, tiled.outWidth, tiled.outHeight, tiled.outWidth * 4, rgbaOutput);
  });
  bench('new direct RGBA compose', () => {
    composeRgbaTilesWasm(pixels, tiled.tiles, tiled.outWidth, tiled.outHeight, tiled.featherWindow);
  });
});
