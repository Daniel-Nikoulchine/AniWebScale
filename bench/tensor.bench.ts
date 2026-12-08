import { describe } from 'vitest';
import { bench } from './bench-profile';
import {
  rgbPlanarToPaddedRgba,
  extractTileRgb,
  featherRamp,
} from '../src/shared/realesrgan-tensor';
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

describe('extractTileRgb', () => {
  bench('512x512 tile from 1280x720 @ 0,0', () => {
    extractTileRgb(largePlanar720, 1280, 720, 0, 0, 512, 512);
  });
  bench('512x512 tile from 1280x720 @ 400,100', () => {
    extractTileRgb(largePlanar720, 1280, 720, 400, 100, 512, 512);
  });
  bench('256x256 tile from 640x360', () => {
    extractTileRgb(planar640, 640, 360, 64, 32, 256, 256);
  });
});

describe('featherRamp', () => {
  bench('length 2048 window 48 (typical 512*4)', () => {
    featherRamp(2048, 48);
  });
  bench('length 1536 window 48 (384*4)', () => {
    featherRamp(1536, 48);
  });
  bench('length 256 window 8 (small tile)', () => {
    featherRamp(256, 8);
  });
});
