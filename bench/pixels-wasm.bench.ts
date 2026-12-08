import './setup-worker-stub';
import { readFileSync, existsSync } from 'node:fs';
import { describe } from 'vitest';
import { bench } from './bench-profile';
import { composeTilesToRgba8 } from '../src/worker/realesrgan-inference-worker.js';

interface PixelsModule {
  memory: WebAssembly.Memory;
  stage_ptr: (kind: number, length: number) => number;
  compose_single_exec: (pixelCount: number) => void;
  compose_output_ptr: () => number;
  compose_output_len: () => number;
}

const width = 320;
const height = 300;
const outWidth = width * 4;
const outHeight = height * 4;
const modelOutput = new Float32Array(3 * outWidth * outHeight);
for (let i = 0; i < modelOutput.length; i += 1) modelOutput[i] = ((i * 17) % 256) / 255;
const tiles = [{ x: 0, y: 0, width, height, rgb: modelOutput }];
const pixels = existsSync('wasm/pixels.wasm')
  ? (await WebAssembly.instantiate(readFileSync('wasm/pixels.wasm'), {})).instance.exports as unknown as PixelsModule
  : null;

describe.skipIf(!pixels)('compose 1280x1200: JS vs WASM SIMD', () => {
  if (!pixels) return;

  bench('JavaScript reference', () => {
    composeTilesToRgba8(tiles, outWidth, outHeight, 48);
  }, { time: 500, warmupTime: 200, iterations: 10 });

  bench('WASM SIMD', () => {
    const batchOffset = pixels.stage_ptr(0, modelOutput.byteLength);
    new Uint8Array(pixels.memory.buffer).set(new Uint8Array(modelOutput.buffer), batchOffset);
    pixels.compose_single_exec(outWidth * outHeight);
    new Uint8Array(
      pixels.memory.buffer, pixels.compose_output_ptr(), pixels.compose_output_len(),
    ).slice();
  }, { time: 500, warmupTime: 200, iterations: 10 });
});
