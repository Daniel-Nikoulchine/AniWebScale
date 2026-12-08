import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it, beforeAll, afterAll, vi } from 'vitest';

vi.hoisted(() => {
  (globalThis as { self?: unknown }).self = { postMessage: () => {} };
});
import {
  composeSingleTileToRgba8,
  composeTilesToRgba8,
  downscaleRgba8Box,
} from '../src/worker/realesrgan-inference-worker.js';
import {
  composeTileResults,
  rgbPlanarToPaddedRgba,
  type InferredTile,
  type TiledInferenceResult,
} from '../src/shared/realesrgan-tensor';
import {
  __setPixelsModuleForTests,
  type PixelsWasmModule,
} from '../src/shared/pixels-wasm';

beforeAll(async () => {
  if (!existsSync('wasm/pixels.wasm')) return;
  const bytes = readFileSync('wasm/pixels.wasm');
  const { instance } = await WebAssembly.instantiate(bytes, {});
  __setPixelsModuleForTests(instance.exports as unknown as PixelsWasmModule);
});

afterAll(() => {
  __setPixelsModuleForTests(null);
});

function planarTile(width: number, height: number, seed: number): Float32Array {
  const pixels = width * height;
  const data = new Float32Array(3 * pixels);
  for (let i = 0; i < pixels; i += 1) {
    data[i] = ((i * 37 + seed * 11) % 256) / 255;
    data[pixels + i] = ((i * 53 + seed * 7) % 256) / 255;
    data[2 * pixels + i] = ((i * 97 + seed * 3) % 256) / 255;
  }
  data[0] = -0.25;
  data[pixels] = 1.25;
  data[2 * pixels] = 0;
  return data;
}

describe('compose parity (tensor vs worker)', () => {
  it('multi-tile feathered compose is byte-identical', () => {
    const tiles: InferredTile[] = [
      { x: 0, y: 0, width: 2, height: 2, rgb: planarTile(8, 8, 1) },
      { x: 1, y: 0, width: 2, height: 2, rgb: planarTile(8, 8, 2) },
    ];
    const tiled: TiledInferenceResult = { tiles, featherWindow: 4, outWidth: 3 * 4, outHeight: 2 * 4 };
    const tensor = composeTileResults(tiled);
    const tensorBytes = rgbPlanarToPaddedRgba(tensor.rgb, tensor.width, tensor.height, tensor.width * 4);
    const workerBytes = composeTilesToRgba8(tiles, tiled.outWidth, tiled.outHeight, tiled.featherWindow);
    expect(Array.from(workerBytes)).toEqual(Array.from(tensorBytes));
  });

  it('single full-cover tile is byte-identical', () => {
    const rgb = planarTile(8, 8, 9);
    const tensor = composeTileResults({
      tiles: [{ x: 0, y: 0, width: 2, height: 2, rgb }],
      featherWindow: 4,
      outWidth: 8,
      outHeight: 8,
    });
    const tensorBytes = rgbPlanarToPaddedRgba(tensor.rgb, tensor.width, tensor.height, tensor.width * 4);
    const workerBytes = composeSingleTileToRgba8(rgb, 8, 8);
    expect(Array.from(workerBytes)).toEqual(Array.from(tensorBytes));
  });

  it('worker box downscale matches an independent scalar box average', () => {
    const srcW = 4;
    const srcH = 4;
    const src = new Uint8Array(srcW * srcH * 4);
    for (let i = 0; i < srcW * srcH; i += 1) {
      src[i * 4] = (i * 13) % 256;
      src[i * 4 + 1] = (i * 29) % 256;
      src[i * 4 + 2] = (i * 71) % 256;
      src[i * 4 + 3] = 255;
    }
    const dstW = 2;
    const dstH = 2;
    const worker = downscaleRgba8Box(src, srcW, srcH, dstW, dstH);
    const reference = new Uint8Array(dstW * dstH * 4);
    for (let dy = 0; dy < dstH; dy += 1) {
      for (let dx = 0; dx < dstW; dx += 1) {
        for (let c = 0; c < 3; c += 1) {
          let sum = 0;
          for (let sy = 0; sy < 2; sy += 1) {
            for (let sx = 0; sx < 2; sx += 1) {
              sum += src[(((dy * 2 + sy) * srcW) + dx * 2 + sx) * 4 + c];
            }
          }
          reference[(dy * dstW + dx) * 4 + c] = Math.round(sum / 4);
        }
        reference[(dy * dstW + dx) * 4 + 3] = 255;
      }
    }
    expect(Array.from(worker)).toEqual(Array.from(reference));
  });
});
