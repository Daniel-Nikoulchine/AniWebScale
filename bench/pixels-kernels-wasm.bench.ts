import './setup-worker-stub';
import { readFileSync, existsSync } from 'node:fs';
import { describe } from 'vitest';
import { bench } from './bench-profile';
import {
  composeTileResults,
  type InferredTile,
  type TiledInferenceResult,
} from '../src/shared/realesrgan-tensor';

interface PixelsModule {
  memory: WebAssembly.Memory;
  stage_ptr: (kind: number, lenBytes: number) => number;
  compose_planar_exec: (
    outW: number, outH: number, feather: number,
    ntiles: number, tileOutW: number, tileOutH: number,
  ) => void;
  acc_output_ptr: () => number;
  acc_output_len: () => number;
}

function makeTileRgb(tileW: number, tileH: number, seed: number): Float32Array {
  const upW = tileW * 4;
  const upH = tileH * 4;
  const a = new Float32Array(3 * upW * upH);
  for (let i = 0; i < a.length; i++) a[i] = ((i * 17 + seed) % 256) / 255;
  return a;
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

function concatTileRgbs(tiled: TiledInferenceResult): Float32Array {
  const total = tiled.tiles.reduce((sum, tile) => sum + tile.rgb.length, 0);
  const batch = new Float32Array(total);
  let offset = 0;
  for (const tile of tiled.tiles) {
    batch.set(tile.rgb, offset);
    offset += tile.rgb.length;
  }
  return batch;
}

function tileDescs(tiles: ReadonlyArray<{ x: number; y: number }>, scale: number): Uint32Array {
  return new Uint32Array(tiles.flatMap(tile => [tile.x * scale, tile.y * scale]));
}

const tiled4 = buildTiledResult(4, 64, 64);
const tiled2x256 = buildTiledResult(2, 256, 256);
const batch4 = concatTileRgbs(tiled4);
const batch2x256 = concatTileRgbs(tiled2x256);
const composeDescs4 = tileDescs(tiled4.tiles, 4);
const composeDescs2x256 = tileDescs(tiled2x256.tiles, 4);
const pooledAcc4 = new Float32Array(3 * tiled4.outWidth * tiled4.outHeight);
const pooledWeights4 = new Float32Array(tiled4.outWidth * tiled4.outHeight);
const pooledAcc2x256 = new Float32Array(3 * tiled2x256.outWidth * tiled2x256.outHeight);
const pooledWeights2x256 = new Float32Array(tiled2x256.outWidth * tiled2x256.outHeight);

const pixels = existsSync('wasm/pixels.wasm')
  ? (await WebAssembly.instantiate(readFileSync('wasm/pixels.wasm'), {})).instance.exports as unknown as PixelsModule
  : null;

describe.skipIf(!pixels)('composePlanarTiles: JS vs WASM', () => {
  if (!pixels) return;

  bench('JS: composeTileResults 4 tiles 64x64 -> 512x512 pooled', () => {
    composeTileResults(tiled4, pooledAcc4, pooledWeights4);
  }, { time: 500, warmupTime: 200, iterations: 10 });

  bench('WASM: compose_planar_exec 4 tiles 64x64 -> 512x512 pooled', () => {
    const batchOffset = pixels.stage_ptr(0, batch4.byteLength);
    new Uint8Array(pixels.memory.buffer).set(
      new Uint8Array(batch4.buffer, batch4.byteOffset, batch4.byteLength),
      batchOffset,
    );
    const descOffset = pixels.stage_ptr(1, composeDescs4.byteLength);
    new Uint8Array(pixels.memory.buffer).set(
      new Uint8Array(composeDescs4.buffer, composeDescs4.byteOffset, composeDescs4.byteLength),
      descOffset,
    );
    pixels.compose_planar_exec(
      tiled4.outWidth, tiled4.outHeight, tiled4.featherWindow,
      tiled4.tiles.length, tiled4.tiles[0]!.width * 4, tiled4.tiles[0]!.height * 4,
    );
    pooledAcc4.set(new Float32Array(
      pixels.memory.buffer, pixels.acc_output_ptr(), pixels.acc_output_len() / 4,
    ));
  }, { time: 500, warmupTime: 200, iterations: 10 });

  bench('JS: composeTileResults 2 tiles 256x256 -> 1024x512 pooled', () => {
    composeTileResults(tiled2x256, pooledAcc2x256, pooledWeights2x256);
  }, { time: 500, warmupTime: 200, iterations: 10 });

  bench('WASM: compose_planar_exec 2 tiles 256x256 -> 1024x512 pooled', () => {
    const batchOffset = pixels.stage_ptr(0, batch2x256.byteLength);
    new Uint8Array(pixels.memory.buffer).set(
      new Uint8Array(batch2x256.buffer, batch2x256.byteOffset, batch2x256.byteLength),
      batchOffset,
    );
    const descOffset = pixels.stage_ptr(1, composeDescs2x256.byteLength);
    new Uint8Array(pixels.memory.buffer).set(
      new Uint8Array(composeDescs2x256.buffer, composeDescs2x256.byteOffset, composeDescs2x256.byteLength),
      descOffset,
    );
    pixels.compose_planar_exec(
      tiled2x256.outWidth, tiled2x256.outHeight, tiled2x256.featherWindow,
      tiled2x256.tiles.length, tiled2x256.tiles[0]!.width * 4, tiled2x256.tiles[0]!.height * 4,
    );
    pooledAcc2x256.set(new Float32Array(
      pixels.memory.buffer, pixels.acc_output_ptr(), pixels.acc_output_len() / 4,
    ));
  }, { time: 500, warmupTime: 200, iterations: 10 });
});
