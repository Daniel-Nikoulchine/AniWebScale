import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it, beforeAll, afterAll, vi } from 'vitest';

vi.hoisted(() => {
  (globalThis as { self?: unknown }).self = { postMessage: () => {} };
});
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

interface PixelsDownscaleModule {
  memory: WebAssembly.Memory;
  stage_ptr: (kind: number, lenBytes: number) => number;
  compose_single_exec: (pixelCount: number) => void;
  compose_output_ptr: () => number;
  compose_output_len: () => number;
  downscale_exec: (srcW: number, srcH: number, dstW: number, dstH: number) => void;
  downscale_output_ptr: () => number;
  downscale_output_len: () => number;
}

let pixelsWasm: PixelsDownscaleModule | null = null;

beforeAll(async () => {
  if (!existsSync('wasm/pixels.wasm')) return;
  const bytes = readFileSync('wasm/pixels.wasm');
  const { instance } = await WebAssembly.instantiate(bytes, {});
  pixelsWasm = instance.exports as unknown as PixelsDownscaleModule;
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

function referenceComposeToRgba8(
  tiles: InferredTile[],
  outW: number,
  outH: number,
  feather: number,
): Uint8Array {
  const outPixels = outW * outH;
  const acc = new Float32Array(3 * outPixels);
  const weights = new Float32Array(outPixels);
  const ramp = (index: number, length: number): number =>
    Math.min(Math.min(index, length - 1 - index) + 1, feather);
  for (const tile of tiles) {
    const upW = tile.width * 4;
    const upH = tile.height * 4;
    const tilePixels = upW * upH;
    for (let row = 0; row < upH; row += 1) {
      const wy = ramp(row, upH);
      const srcRow = row * upW;
      const outRowBase = (tile.y * 4 + row) * outW + tile.x * 4;
      for (let col = 0; col < upW; col += 1) {
        const weight = Math.min(ramp(col, upW), wy);
        const srcIndex = srcRow + col;
        const outIndex = outRowBase + col;
        acc[outIndex] = acc[outIndex]! + tile.rgb[srcIndex]! * weight;
        acc[outPixels + outIndex] = acc[outPixels + outIndex]! + tile.rgb[tilePixels + srcIndex]! * weight;
        acc[2 * outPixels + outIndex] = acc[2 * outPixels + outIndex]! + tile.rgb[2 * tilePixels + srcIndex]! * weight;
        weights[outIndex] = weights[outIndex]! + weight;
      }
    }
  }
  const rgba = new Uint8Array(4 * outPixels);
  const byte = (value: number): number => (((value <= 0 ? 0 : value >= 1 ? 1 : value) * 255) + 0.5) | 0;
  for (let i = 0; i < outPixels; i += 1) {
    const w = weights[i] || 1;
    rgba[i * 4] = byte(acc[i]! / w);
    rgba[i * 4 + 1] = byte(acc[outPixels + i]! / w);
    rgba[i * 4 + 2] = byte(acc[2 * outPixels + i]! / w);
    rgba[i * 4 + 3] = 255;
  }
  return rgba;
}

function referenceDownscaleBox(
  rgba: Uint8Array,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
): Uint8Array {
  const out = new Uint8Array(dstW * dstH * 4);
  for (let dy = 0; dy < dstH; dy += 1) {
    const yStart = (dy * srcH) / dstH;
    const yEnd = ((dy + 1) * srcH) / dstH;
    for (let dx = 0; dx < dstW; dx += 1) {
      const xStart = (dx * srcW) / dstW;
      const xEnd = ((dx + 1) * srcW) / dstW;
      let r = 0;
      let g = 0;
      let b = 0;
      let area = 0;
      for (let sy = Math.floor(yStart); sy < yEnd && sy < srcH; sy += 1) {
        const yOverlap = Math.min(sy + 1, yEnd) - Math.max(sy, yStart);
        for (let sx = Math.floor(xStart); sx < xEnd && sx < srcW; sx += 1) {
          const xOverlap = Math.min(sx + 1, xEnd) - Math.max(sx, xStart);
          const weight = xOverlap * yOverlap;
          const srcOffset = (sy * srcW + sx) * 4;
          r += rgba[srcOffset]! * weight;
          g += rgba[srcOffset + 1]! * weight;
          b += rgba[srcOffset + 2]! * weight;
          area += weight;
        }
      }
      const dstOffset = (dy * dstW + dx) * 4;
      out[dstOffset] = Math.round(r / area);
      out[dstOffset + 1] = Math.round(g / area);
      out[dstOffset + 2] = Math.round(b / area);
      out[dstOffset + 3] = 255;
    }
  }
  return out;
}

describe('compose parity (tensor vs scalar reference)', () => {
  it('multi-tile feathered compose is byte-identical', () => {
    const tiles: InferredTile[] = [
      { x: 0, y: 0, width: 2, height: 2, rgb: planarTile(8, 8, 1) },
      { x: 1, y: 0, width: 2, height: 2, rgb: planarTile(8, 8, 2) },
    ];
    const tiled: TiledInferenceResult = { tiles, featherWindow: 4, outWidth: 3 * 4, outHeight: 2 * 4 };
    const tensor = composeTileResults(tiled);
    const tensorBytes = rgbPlanarToPaddedRgba(tensor.rgb, tensor.width, tensor.height, tensor.width * 4);
    const referenceBytes = referenceComposeToRgba8(tiles, tiled.outWidth, tiled.outHeight, tiled.featherWindow);
    expect(Array.from(tensorBytes)).toEqual(Array.from(referenceBytes));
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
    const directBytes = rgbPlanarToPaddedRgba(rgb, 8, 8, 8 * 4);
    expect(Array.from(directBytes)).toEqual(Array.from(tensorBytes));
  });

  it('wasm box downscale matches a scalar box average', () => {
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
    if (!pixelsWasm) throw new Error('pixels.wasm unavailable');
    const planar = new Float32Array(3 * srcW * srcH);
    for (let i = 0; i < srcW * srcH; i += 1) {
      planar[i] = src[i * 4]! / 255;
      planar[srcW * srcH + i] = src[i * 4 + 1]! / 255;
      planar[2 * srcW * srcH + i] = src[i * 4 + 2]! / 255;
    }
    const u8 = () => new Uint8Array(pixelsWasm!.memory.buffer);
    const offset = pixelsWasm.stage_ptr(0, planar.byteLength);
    u8().set(new Uint8Array(planar.buffer, planar.byteOffset, planar.byteLength), offset);
    pixelsWasm.compose_single_exec(srcW * srcH);
    const rgba = u8().slice(pixelsWasm.compose_output_ptr(), pixelsWasm.compose_output_ptr() + pixelsWasm.compose_output_len());
    pixelsWasm.downscale_exec(srcW, srcH, dstW, dstH);
    const actual = u8().slice(pixelsWasm.downscale_output_ptr(), pixelsWasm.downscale_output_ptr() + pixelsWasm.downscale_output_len());
    const reference = referenceDownscaleBox(rgba, srcW, srcH, dstW, dstH);
    expect(Array.from(actual)).toEqual(Array.from(reference));
  });
});
