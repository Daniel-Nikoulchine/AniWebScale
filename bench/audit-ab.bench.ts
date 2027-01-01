import './setup-worker-stub';
import { describe } from 'vitest';
import { bench } from './bench-profile';
import { planReadback, unpackReadback } from '../src/shared/realesrgan-readback';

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

describe('readback unpack 1280x720 padded rows', () => {
  bench('old subarray per row', () => { oldUnpackRows(padded, W, H, plan.bytesPerRow, out); });
  bench('new word copy', () => { unpackReadback(padded, W, H, 'rgba8unorm', out); });
});
