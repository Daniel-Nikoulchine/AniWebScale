import { readFileSync, existsSync } from 'node:fs';
import { describe, expect, it, beforeAll, afterEach, vi } from 'vitest';
vi.hoisted(() => {
  (globalThis as { self?: unknown }).self = { postMessage: () => {} };
});
import {
  planUniformTiles,
  defaultSingleTileMaxHeight,
} from '../src/shared/realesrgan-tile-geometry';
import {
  composeTileResults,
  extractTilePlanar,
  type InferredTile,
  type TiledInferenceResult,
} from '../src/shared/realesrgan-tensor';
import {
  __setPixelsModuleForTests,
  type PixelsWasmModule,
} from '../src/shared/pixels-wasm';

interface PixelsModule {
  memory: WebAssembly.Memory;
  stage_ptr: (kind: number, lenBytes: number) => number;
  compose_exec: (
    outW: number, outH: number, feather: number,
    ntiles: number, tileOutW: number, tileOutH: number,
  ) => void;
  compose_single_exec: (pixelCount: number) => void;
  compose_output_ptr: () => number;
  compose_output_len: () => number;
  downscale_exec: (srcW: number, srcH: number, dstW: number, dstH: number) => void;
  downscale_output_ptr: () => number;
  downscale_output_len: () => number;
  compose_planar_exec: (
    outW: number, outH: number, feather: number,
    ntiles: number, tileOutW: number, tileOutH: number,
  ) => void;
  acc_output_ptr: () => number;
  acc_output_len: () => number;
}

let pixels: PixelsModule;
const pixelsAvailable = existsSync('wasm/pixels.wasm');

beforeAll(async () => {
  const bytes = readFileSync('wasm/pixels.wasm');
  const { instance } = await WebAssembly.instantiate(bytes, {});
  pixels = instance.exports as unknown as PixelsModule;
  for (const name of ['memory', 'stage_ptr', 'compose_exec', 'compose_single_exec', 'compose_output_ptr', 'compose_output_len', 'downscale_exec', 'downscale_output_ptr', 'downscale_output_len', 'compose_planar_exec', 'acc_output_ptr', 'acc_output_len']) {
    expect(pixels, `wasm export ${name}`).toHaveProperty(name);
  }
});

function composeViaWasm(
  modelOut: Float32Array,
  tilesXY: Array<[number, number]>,
  tileOutW: number,
  tileOutH: number,
  outW: number,
  outH: number,
  feather: number,
): Uint8Array {
  const u8 = () => new Uint8Array(pixels.memory.buffer);
  const u32 = () => new Uint32Array(pixels.memory.buffer);
  const batchOff = pixels.stage_ptr(0, modelOut.byteLength);
  u8().set(new Uint8Array(modelOut.buffer, modelOut.byteOffset, modelOut.byteLength), batchOff);
  const descs = new Uint32Array(tilesXY.flatMap(([x, y]) => [x, y]));
  const descOff = pixels.stage_ptr(1, descs.byteLength);
  u32().set(descs, descOff / 4);
  pixels.compose_exec(outW, outH, feather, tilesXY.length, tileOutW, tileOutH);
  const ptr = pixels.compose_output_ptr();
  const len = pixels.compose_output_len();
  expect(len).toBe(outW * outH * 4);
  return u8().slice(ptr, ptr + len);
}

function stackTiles(
  frame: Float32Array,
  frameW: number,
  frameH: number,
  tiles: Array<{ x: number; y: number; width: number; height: number }>,
): Float32Array {
  const tilePixels = tiles[0]!.width * tiles[0]!.height;
  const batch = new Float32Array(tiles.length * 3 * tilePixels);
  tiles.forEach((tile, index) => {
    extractTilePlanar(
      frame, frameW, frameH, tile.x, tile.y, tile.width, tile.height,
      batch.subarray(index * 3 * tilePixels, (index + 1) * 3 * tilePixels),
    );
  });
  return batch;
}

function splitBatch(
  batched: Float32Array,
  tiles: Array<{ x: number; y: number; width: number; height: number }>,
): InferredTile[] {
  const upPixels = tiles[0]!.width * 4 * (tiles[0]!.height * 4);
  return tiles.map((tile, index) => ({
    ...tile,
    rgb: batched.subarray(index * 3 * upPixels, (index + 1) * 3 * upPixels),
  }));
}

function fakeModelOutput(
  frame: Float32Array,
  frameW: number,
  frameH: number,
  tiles: Array<{ x: number; y: number; width: number; height: number }>,
): Float32Array {
  const batch = stackTiles(frame, frameW, frameH, tiles);
  const fakeOut = new Float32Array(batch.length * 16);
  for (let i = 0; i < fakeOut.length; i += 1) {
    fakeOut[i] = Math.min(1, batch[i % batch.length]! * 2);
  }
  return fakeOut;
}

function composePlanarOracle(tiled: TiledInferenceResult): Float32Array {
  const outWidth = tiled.outWidth;
  const outHeight = tiled.outHeight;
  const outPixels = outWidth * outHeight;
  const acc = new Float32Array(3 * outPixels);
  const weights = new Float32Array(outPixels);
  const ramp = (index: number, length: number): number =>
    Math.min(Math.min(index, length - 1 - index) + 1, tiled.featherWindow);
  for (const tile of tiled.tiles) {
    const upW = tile.width * 4;
    const upH = tile.height * 4;
    const tilePixels = upW * upH;
    for (let row = 0; row < upH; row += 1) {
      const wy = ramp(row, upH);
      const srcRow = row * upW;
      const outRowBase = (tile.y * 4 + row) * outWidth + tile.x * 4;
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
  for (let i = 0; i < outPixels; i += 1) {
    const w = weights[i] || 1;
    acc[i] = acc[i]! / w;
    acc[outPixels + i] = acc[outPixels + i]! / w;
    acc[2 * outPixels + i] = acc[2 * outPixels + i]! / w;
  }
  return acc;
}

function referenceComposeToRgba8(
  tiles: InferredTile[],
  outW: number,
  outH: number,
  feather: number,
): Uint8Array {
  const planar = composePlanarOracle({ tiles, featherWindow: feather, outWidth: outW, outHeight: outH });
  const outPixels = outW * outH;
  const rgba = new Uint8Array(4 * outPixels);
  const byte = (value: number): number => (((value <= 0 ? 0 : value >= 1 ? 1 : value) * 255) + 0.5) | 0;
  for (let i = 0; i < outPixels; i += 1) {
    rgba[i * 4] = byte(planar[i]!);
    rgba[i * 4 + 1] = byte(planar[outPixels + i]!);
    rgba[i * 4 + 2] = byte(planar[2 * outPixels + i]!);
    rgba[i * 4 + 3] = 255;
  }
  return rgba;
}

function composeViaReference(
  frame: Float32Array,
  frameW: number,
  frameH: number,
  tiles: Array<{ x: number; y: number; width: number; height: number }>,
  outW: number,
  outH: number,
  feather: number,
): Uint8Array {
  const fakeOut = fakeModelOutput(frame, frameW, frameH, tiles);
  return referenceComposeToRgba8(splitBatch(fakeOut, tiles), outW, outH, feather);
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

function downscaledViaWasm(w: number, h: number, dw: number, dh: number, seed: number): { rgba: Uint8Array; out: Uint8Array } {
  const rand = lcg(seed);
  const rgb = new Float32Array(3 * w * h);
  for (let i = 0; i < rgb.length; i += 1) rgb[i] = rand();
  const u8 = () => new Uint8Array(pixels.memory.buffer);
  const offset = pixels.stage_ptr(0, rgb.byteLength);
  u8().set(new Uint8Array(rgb.buffer, rgb.byteOffset, rgb.byteLength), offset);
  pixels.compose_single_exec(w * h);
  const rgba = u8().slice(pixels.compose_output_ptr(), pixels.compose_output_ptr() + pixels.compose_output_len());
  pixels.downscale_exec(w, h, dw, dh);
  const out = u8().slice(pixels.downscale_output_ptr(), pixels.downscale_output_ptr() + pixels.downscale_output_len());
  return { rgba, out };
}

function tileDescs(tiles: Array<{ x: number; y: number }>): Array<[number, number]> {
  return tiles.map(t => [t.x * 4, t.y * 4]);
}

function psnr(a: Uint8Array, b: Uint8Array): number {
  expect(a.length).toBe(b.length);
  let mse = 0;
  for (let i = 0; i < a.length; i += 1) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    mse += d * d;
  }
  mse /= a.length;
  if (mse === 0) return Number.POSITIVE_INFINITY;
  return 10 * Math.log10(255 * 255 / mse);
}

function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function stageBatchValues(values: Float32Array): void {
  const offset = pixels.stage_ptr(0, values.byteLength);
  new Uint8Array(pixels.memory.buffer).set(
    new Uint8Array(values.buffer, values.byteOffset, values.byteLength),
    offset,
  );
}

function stageTilePairs(pairs: ReadonlyArray<readonly [number, number]>): void {
  const descs = new Uint32Array(pairs.flatMap(([x, y]) => [x, y]));
  const offset = pixels.stage_ptr(1, descs.byteLength);
  new Uint8Array(pixels.memory.buffer).set(
    new Uint8Array(descs.buffer, descs.byteOffset, descs.byteLength),
    offset,
  );
}

function readAccFloats(expectedCount: number): Float32Array {
  expect(pixels.acc_output_len()).toBe(expectedCount * 4);
  return new Float32Array(pixels.memory.buffer, pixels.acc_output_ptr(), expectedCount).slice();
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

describe.skipIf(!pixelsAvailable)('pixels.wasm compose', () => {
  it('converts planar RGB to exact RGBA bytes on the single-tile path', () => {
    const rgb = new Float32Array([0, 0.25, 0.5, 1, 1, 0.5, 0.25, 0, 0.5, 1, 0, 0.25]);
    const offset = pixels.stage_ptr(0, rgb.byteLength);
    new Uint8Array(pixels.memory.buffer).set(new Uint8Array(rgb.buffer), offset);
    pixels.compose_single_exec(4);
    const output = new Uint8Array(pixels.memory.buffer, pixels.compose_output_ptr(), pixels.compose_output_len());
    expect(output).toEqual(new Uint8Array([
      0, 255, 128, 255, 64, 128, 255, 255, 128, 64, 0, 255, 255, 0, 64, 255,
    ]));
  });

  it('is byte-identical on integer-exact fixtures', () => {
    const W = 4;
    const H = 600;
    const gate = defaultSingleTileMaxHeight(W, H, 512);
    const tiles = planUniformTiles(W, H, 512, 24, gate);
    expect(tiles).toHaveLength(2);
    const frame = new Float32Array(3 * W * H).fill(0.5);
    const tileOutW = tiles[0]!.width * 4;
    const tileOutH = tiles[0]!.height * 4;
    const fakeOut = fakeModelOutput(frame, W, H, tiles);
    const expected = referenceComposeToRgba8(splitBatch(fakeOut, tiles), W * 4, H * 4, 48);
    const actual = composeViaWasm(fakeOut, tileDescs(tiles), tileOutW, tileOutH, W * 4, H * 4, 48);
    expect(actual).toEqual(expected);
  });

  it('matches the scalar reference at high PSNR on procedural frames', () => {
    const W = 64;
    const H = 600;
    const gate = defaultSingleTileMaxHeight(W, H, 512);
    const tiles = planUniformTiles(W, H, 512, 24, gate);
    expect(tiles.length).toBeGreaterThan(1);
    const rand = lcg(77);
    const frame = new Float32Array(3 * W * H);
    for (let i = 0; i < frame.length; i += 1) frame[i] = rand();
    const tileOutW = tiles[0]!.width * 4;
    const tileOutH = tiles[0]!.height * 4;
    const expected = composeViaReference(frame, W, H, tiles, W * 4, H * 4, 48);
    const fakeOut = fakeModelOutput(frame, W, H, tiles);
    const actual = composeViaWasm(fakeOut, tileDescs(tiles), tileOutW, tileOutH, W * 4, H * 4, 48);
    const db = psnr(expected, actual);
    console.info(`[pixels-wasm] PSNR vs scalar reference: ${db === Infinity ? 'inf' : db.toFixed(1)} dB`);
    expect(db).toBeGreaterThanOrEqual(90);
  });

  it('reuses scratch across frames (growth path: small then large)', () => {
    const small = new Float32Array(3 * 4 * 600).fill(0.25);
    const tilesS = planUniformTiles(4, 600, 512, 24, defaultSingleTileMaxHeight(4, 600, 512));
    const fakeS = fakeModelOutput(small, 4, 600, tilesS);
    const outS = composeViaWasm(fakeS, tileDescs(tilesS), tilesS[0]!.width * 4, tilesS[0]!.height * 4, 16, 2400, 48);
    expect(outS.length).toBe(16 * 2400 * 4);
    expect(outS.every((value, index) => value === (index % 4 === 3 ? 255 : 128))).toBe(true);
    const big = new Float32Array(3 * 64 * 600).fill(0.75);
    const tilesB = planUniformTiles(64, 600, 512, 24, defaultSingleTileMaxHeight(64, 600, 512));
    const fakeB = fakeModelOutput(big, 64, 600, tilesB);
    const outB = composeViaWasm(fakeB, tileDescs(tilesB), tilesB[0]!.width * 4, tilesB[0]!.height * 4, 256, 2400, 48);
    expect(outB.length).toBe(256 * 2400 * 4);
    expect(outB.every(value => value === 255)).toBe(true);
  });

  it('downscale_exec is byte-identical to the scalar box downscale on pow2 ratios', () => {
    for (const [w, h, dw, dh, seed] of [[64, 48, 32, 24, 1], [64, 48, 16, 12, 2], [256, 256, 64, 64, 8]] as const) {
      const { rgba, out } = downscaledViaWasm(w, h, dw, dh, seed);
      expect(out).toEqual(referenceDownscaleBox(rgba, w, h, dw, dh));
    }
  });

  it('downscale_exec is byte-identical to the scalar box downscale on general ratios', () => {
    for (const [w, h, dw, dh, seed] of [[63, 47, 29, 19, 3], [128, 96, 100, 75, 4], [320, 240, 213, 157, 6], [17, 13, 5, 4, 7]] as const) {
      const { rgba, out } = downscaledViaWasm(w, h, dw, dh, seed);
      expect(out).toEqual(referenceDownscaleBox(rgba, w, h, dw, dh));
    }
  });

});

describe.skipIf(!pixelsAvailable)('pixels.wasm compose_planar', () => {
  afterEach(() => {
    __setPixelsModuleForTests(null);
  });

  it('compose_planar_exec matches composeTileResults including uncovered pixels', () => {
    const makeRgb = (seed: number): Float32Array => {
      const rand = lcg(seed);
      const data = new Float32Array(3 * 8 * 8);
      for (let i = 0; i < data.length; i += 1) data[i] = rand() * 1.4 - 0.2;
      data[0] = -0.25;
      data[64] = 1.25;
      data[128] = 0;
      return data;
    };
    const tiles: InferredTile[] = [
      { x: 0, y: 0, width: 2, height: 2, rgb: makeRgb(21) },
      { x: 1, y: 0, width: 2, height: 2, rgb: makeRgb(22) },
    ];
    const tiled: TiledInferenceResult = { tiles, featherWindow: 4, outWidth: 14, outHeight: 8 };
    const expected = composePlanarOracle(tiled);
    const batch = new Float32Array(tiles[0]!.rgb.length + tiles[1]!.rgb.length);
    batch.set(tiles[0]!.rgb, 0);
    batch.set(tiles[1]!.rgb, tiles[0]!.rgb.length);
    stageBatchValues(batch);
    stageTilePairs(tiles.map((tile) => [tile.x * 4, tile.y * 4] as const));
    pixels.compose_planar_exec(14, 8, 4, tiles.length, 8, 8);
    const actual = readAccFloats(expected.length);
    expectCloseF32(actual, expected);
    __setPixelsModuleForTests(pixels as unknown as PixelsWasmModule);
    expectCloseF32(composeTileResults(tiled).rgb, expected);
    for (let row = 0; row < 8; row += 1) {
      for (let col = 12; col < 14; col += 1) {
        const p = row * 14 + col;
        expect(actual[p]).toBe(0);
        expect(actual[14 * 8 + p]).toBe(0);
        expect(actual[2 * 14 * 8 + p]).toBe(0);
      }
    }
  });
});
