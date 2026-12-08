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

  it('composeTileResults multi-tile matches the JS reference', () => {
    const tiled = makeTiled(21);
    const expected = composeTileResults(tiled).rgb.slice();
    __setPixelsModuleForTests(pixels);
    const actual = composeTileResults(tiled).rgb;
    expectCloseF32(actual, expected);
  });

  it('composeTileResults with pooled buffers matches the JS reference', () => {
    const tiled = makeTiled(31);
    const outPixels = tiled.outWidth * tiled.outHeight;
    const expectedAcc = new Float32Array(3 * outPixels);
    const expectedWeights = new Float32Array(outPixels);
    const expected = composeTileResults(tiled, expectedAcc, expectedWeights).rgb.slice();
    __setPixelsModuleForTests(pixels);
    const actualAcc = new Float32Array(3 * outPixels);
    const actualWeights = new Float32Array(outPixels);
    const actual = composeTileResults(tiled, actualAcc, actualWeights).rgb;
    expectCloseF32(actual, expected);
  });

  it('a trapping compose exec disables the module and falls back to JS', () => {
    const tiled = makeTiled(41);
    const expected = composeTileResults(tiled).rgb.slice();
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
    const actual = composeTileResults(tiled).rgb;
    expectCloseF32(actual, expected);
    expect(readyPixelsModule()).toBeNull();
  });

  it('a partial fake without compose_planar_exec degrades to JS without disabling', () => {
    const tiled = makeTiled(51);
    const expected = composeTileResults(tiled).rgb.slice();
    const fake = {
      memory: pixels!.memory,
      stage_ptr: pixels!.stage_ptr,
      acc_output_ptr: pixels!.acc_output_ptr,
      acc_output_len: pixels!.acc_output_len,
    } as unknown as PixelsWasmModule;
    __setPixelsModuleForTests(fake);
    const actual = composeTileResults(tiled).rgb;
    expectCloseF32(actual, expected);
    expect(readyPixelsModule()).toBe(fake);
  });
});
