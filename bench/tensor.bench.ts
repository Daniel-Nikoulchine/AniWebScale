import { describe } from 'vitest';
import { bench } from './bench-profile';
import { rgbPlanarToPaddedRgba } from '../src/shared/realesrgan-tensor';
import { cachedFeatherRamp, extractTilePlanar } from '../src/shared/realesrgan-compose-kernels';
import { planReadback } from '../src/shared/realesrgan-readback';

function makePlanar(w: number, h: number): Float32Array {
  const p = new Float32Array(3 * w * h);
  for (let i = 0; i < p.length; i++) p[i] = (i % 256) / 255;
  return p;
}

const planar640 = makePlanar(640, 360);
const planar720 = makePlanar(1280, 720);

const largePlanar720 = makePlanar(1280, 720);

describe('rgbPlanarToPaddedRgba (fused pad)', () => {
  bench('640x360 tight (bytesPerRow = w*4)', () => {
    rgbPlanarToPaddedRgba(planar640, 640, 360, 640 * 4);
  });
  bench('640x360 padded (WebGPU 256-aligned)', () => {
    const { bytesPerRow } = planReadback(640, 360, 'rgba8unorm');
    rgbPlanarToPaddedRgba(planar640, 640, 360, bytesPerRow);
  });
  bench('1280x720 padded', () => {
    const { bytesPerRow } = planReadback(1280, 720, 'rgba8unorm');
    rgbPlanarToPaddedRgba(planar720, 1280, 720, bytesPerRow);
  });
  bench('1280x720 padded with reused out buffer', () => {
    const { bytesPerRow } = planReadback(1280, 720, 'rgba8unorm');
    const out = new Uint8Array(bytesPerRow * 720);
    rgbPlanarToPaddedRgba(planar720, 1280, 720, bytesPerRow, out);
  });
});

describe('extractTilePlanar', () => {
  bench('512x512 tile from 1280x720 @ 0,0', () => {
    extractTilePlanar(largePlanar720, 1280, 720, 0, 0, 512, 512);
  });
  bench('512x512 tile from 1280x720 @ 400,100', () => {
    extractTilePlanar(largePlanar720, 1280, 720, 400, 100, 512, 512);
  });
  bench('256x256 tile from 640x360', () => {
    extractTilePlanar(planar640, 640, 360, 64, 32, 256, 256);
  });
});

describe('cachedFeatherRamp', () => {
  bench('length 2048 window 48 (typical 512*4)', () => {
    cachedFeatherRamp(2048, 48);
  });
  bench('length 1536 window 48 (384*4)', () => {
    cachedFeatherRamp(1536, 48);
  });
  bench('length 256 window 8 (small tile)', () => {
    cachedFeatherRamp(256, 8);
  });
});
