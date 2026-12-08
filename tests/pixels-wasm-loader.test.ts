import { readFileSync, existsSync } from 'node:fs';
import { describe, expect, it, beforeAll, beforeEach, afterEach } from 'vitest';
import {
  __setPixelsModuleForTests,
  readyPixelsModule,
  startPixelsWasmLoad,
  type PixelsWasmModule,
} from '../src/shared/pixels-wasm';
import {
  composeTileResults,
  type InferredTile,
  type TiledInferenceResult,
} from '../src/shared/realesrgan-tensor';

let pixels: PixelsWasmModule | null = null;
const pixelsAvailable = existsSync('wasm/pixels.wasm');

beforeAll(async () => {
  if (!pixelsAvailable) return;
  const bytes = readFileSync('wasm/pixels.wasm');
  const { instance } = await WebAssembly.instantiate(bytes, {});
  pixels = instance.exports as unknown as PixelsWasmModule;
});

function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function expectCloseF32(actual: Float32Array, expected: Float32Array): void {
  expect(actual.length).toBe(expected.length);
  let maxDiff = 0;
  for (let i = 0; i < actual.length; i += 1) {
    const diff = Math.abs((actual[i] ?? 0) - (expected[i] ?? 0));
    if (diff > maxDiff) maxDiff = diff;
  }
  expect(maxDiff).toBeLessThan(1e-6);
}

function rampValue(index: number, length: number, feather: number): number {
  return Math.min(Math.min(index, length - 1 - index) + 1, feather);
}

function composeOracle(tiled: TiledInferenceResult): Float32Array {
  const outWidth = tiled.outWidth;
  const outHeight = tiled.outHeight;
  const outPixels = outWidth * outHeight;
  const acc = new Float32Array(3 * outPixels);
  const weights = new Float32Array(outPixels);
  for (const tile of tiled.tiles) {
    const upW = tile.width * 4;
    const upH = tile.height * 4;
    const tilePixels = upW * upH;
    const baseX = tile.x * 4;
    const baseY = tile.y * 4;
    for (let row = 0; row < upH; row += 1) {
      const wy = rampValue(row, upH, tiled.featherWindow);
      const srcRow = row * upW;
      const outRowBase = (baseY + row) * outWidth + baseX;
      for (let col = 0; col < upW; col += 1) {
        const weight = Math.min(rampValue(col, upW, tiled.featherWindow), wy);
        const srcIndex = srcRow + col;
        const outIndex = outRowBase + col;
        acc[outIndex] = acc[outIndex]! + tile.rgb[srcIndex]! * weight;
        acc[outPixels + outIndex] = acc[outPixels + outIndex]! + tile.rgb[tilePixels + srcIndex]! * weight;
        acc[2 * outPixels + outIndex] = acc[2 * outPixels + outIndex]! + tile.rgb[2 * tilePixels + srcIndex]! * weight;
        weights[outIndex] = weights[outIndex]! + weight;
      }
    }
  }
  for (let i = 0; i < outPixels; i += 1) {
    const w = weights[i] || 1;
    acc[i] = acc[i]! / w;
    acc[outPixels + i] = acc[outPixels + i]! / w;
    acc[2 * outPixels + i] = acc[2 * outPixels + i]! / w;
  }
  return acc;
}

function makeTiles(seedBase: number): InferredTile[] {
  const makeRgb = (seed: number): Float32Array => {
    const rand = lcg(seed);
    const data = new Float32Array(3 * 8 * 8);
    for (let i = 0; i < data.length; i += 1) data[i] = rand() * 1.4 - 0.2;
    data[0] = -0.25;
    data[64] = 1.25;
    data[128] = 0;
    return data;
  };
  return [
    { x: 0, y: 0, width: 2, height: 2, rgb: makeRgb(seedBase) },
    { x: 1, y: 0, width: 2, height: 2, rgb: makeRgb(seedBase + 1) },
  ];
}

function makeTiled(seedBase: number): TiledInferenceResult {
  return {
    tiles: makeTiles(seedBase),
    featherWindow: 4,
    outWidth: 14,
    outHeight: 8,
  };
}

describe('pixels wasm loader without an extension runtime', () => {
  beforeEach(() => {
    __setPixelsModuleForTests(null);
  });

  afterEach(() => {
    __setPixelsModuleForTests(null);
  });

  it('startPixelsWasmLoad resolves null quietly in node', async () => {
    await expect(startPixelsWasmLoad()).resolves.toBeNull();
    expect(readyPixelsModule()).toBeNull();
  });

  it('composeTileResults throws without a module but the single-tile shortcut still returns', () => {
    const tiled = makeTiled(61);
    expect(() => composeTileResults(tiled)).toThrow('pixels.wasm module unavailable');
    const rgb = tiled.tiles[0]!.rgb;
    const single: TiledInferenceResult = {
      tiles: [{ x: 0, y: 0, width: 2, height: 2, rgb }],
      featherWindow: 4,
      outWidth: 8,
      outHeight: 8,
    };
    expect(composeTileResults(single).rgb).toBe(rgb);
  });
});

describe.skipIf(!pixelsAvailable)('pixels wasm loader compose integration', () => {
  beforeEach(() => {
    __setPixelsModuleForTests(null);
  });

  afterEach(() => {
    __setPixelsModuleForTests(null);
  });

  it('exposes the injected module and clears it on null', () => {
    __setPixelsModuleForTests(pixels);
    expect(readyPixelsModule()).toBe(pixels);
    __setPixelsModuleForTests(null);
    expect(readyPixelsModule()).toBeNull();
  });

  it('composeTileResults multi-tile matches the scalar oracle', () => {
    const tiled = makeTiled(21);
    const expected = composeOracle(tiled);
    __setPixelsModuleForTests(pixels);
    const actual = composeTileResults(tiled).rgb;
    expectCloseF32(actual, expected);
  });

  it('composeTileResults with a pooled accumulator matches the scalar oracle', () => {
    const tiled = makeTiled(31);
    const expected = composeOracle(tiled);
    __setPixelsModuleForTests(pixels);
    const acc = new Float32Array(3 * tiled.outWidth * tiled.outHeight);
    const composed = composeTileResults(tiled, acc);
    expect(composed.rgb).toBe(acc);
    expectCloseF32(composed.rgb, expected);
  });

  it('a trapping compose exec throws and disables the module', () => {
    const tiled = makeTiled(41);
    const fake = {
      memory: pixels!.memory,
      stage_ptr: pixels!.stage_ptr,
      acc_output_ptr: pixels!.acc_output_ptr,
      acc_output_len: pixels!.acc_output_len,
      compose_planar_exec: () => {
        throw new Error('pixels.wasm trap');
      },
    } as unknown as PixelsWasmModule;
    __setPixelsModuleForTests(fake);
    expect(readyPixelsModule()).toBe(fake);
    expect(() => composeTileResults(tiled)).toThrow('pixels.wasm compose failed');
    expect(readyPixelsModule()).toBeNull();
  });

  it('a partial fake without compose_planar_exec throws without disabling', () => {
    const tiled = makeTiled(51);
    const fake = {
      memory: pixels!.memory,
      stage_ptr: pixels!.stage_ptr,
      acc_output_ptr: pixels!.acc_output_ptr,
      acc_output_len: pixels!.acc_output_len,
    } as unknown as PixelsWasmModule;
    __setPixelsModuleForTests(fake);
    expect(() => composeTileResults(tiled)).toThrow('pixels.wasm compose failed');
    expect(readyPixelsModule()).toBe(fake);
  });

  it('non-uniform tiles throw without disabling the module', () => {
    const tiles = makeTiles(71);
    const small = new Float32Array(3 * 4 * 4);
    small.fill(0.5);
    const tiled: TiledInferenceResult = {
      tiles: [...tiles, { x: 2, y: 0, width: 1, height: 1, rgb: small }],
      featherWindow: 4,
      outWidth: 14,
      outHeight: 8,
    };
    __setPixelsModuleForTests(pixels);
    expect(() => composeTileResults(tiled)).toThrow('pixels.wasm compose failed');
    expect(readyPixelsModule()).toBe(pixels);
  });
});
