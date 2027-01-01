import './setup-worker-stub';
import { describe } from 'vitest';
import { bench } from './bench-profile';
import { planReadback, unpackReadback, unpackReadbackToPlanarRgb } from '../src/shared/realesrgan-readback';
import { RealEsrganBufferPool } from '../src/shared/realesrgan-buffer-pool';

const readback640Plan = planReadback(640, 360, 'rgba8unorm');
const padded640 = new Uint8Array(readback640Plan.byteLength);
for (let i = 0; i < padded640.length; i++) padded640[i] = (i * 31) & 0xff;
const readback720Plan = planReadback(1280, 720, 'rgba8unorm');
const padded720 = new Uint8Array(readback720Plan.byteLength);
for (let i = 0; i < padded720.length; i++) padded720[i] = (i * 31) & 0xff;
const pooledOut640 = new Uint8Array(640 * 360 * 4);
const pooledOut720 = new Uint8Array(1280 * 720 * 4);

const pool = new RealEsrganBufferPool(2);

describe('readback — plan / unpack', () => {
  bench('planReadback 640x360 rgba8', () => {
    planReadback(640, 360, 'rgba8unorm');
  });
  bench('planReadback 1920x1080 rgba16float', () => {
    planReadback(1920, 1080, 'rgba16float');
  });
  bench('unpackReadback 640x360 rgba8', () => {
    unpackReadback(padded640, 640, 360, 'rgba8unorm');
  });
  bench('unpackReadback 640x360 rgba8 -> pooled out (drain path)', () => {
    unpackReadback(padded640, 640, 360, 'rgba8unorm', pooledOut640);
  });
  bench('unpackReadback 1280x720 rgba8 -> pooled out (drain path)', () => {
    unpackReadback(padded720, 1280, 720, 'rgba8unorm', pooledOut720);
  });
  bench('unpackReadbackToPlanarRgb 640x360 fused', () => {
    unpackReadbackToPlanarRgb(padded640, 640, 360, 'rgba8unorm');
  });
  const readback1080Plan = planReadback(1920, 1080, 'rgba8unorm');
  const padded1080 = new Uint8Array(readback1080Plan.byteLength);
  for (let i = 0; i < padded1080.length; i++) padded1080[i] = (i * 31) & 0xff;
  const pooledOut1080 = new Uint8Array(1920 * 1080 * 4);
  bench('planReadback 1920x1080 rgba8', () => {
    planReadback(1920, 1080, 'rgba8unorm');
  });
  bench('unpackReadback 1920x1080 rgba8 -> pooled out (drain path)', () => {
    unpackReadback(padded1080, 1920, 1080, 'rgba8unorm', pooledOut1080);
  });
});

describe('RealEsrganBufferPool', () => {
  bench('acquire/release 1MB hit', () => {
    const b = pool.acquire(1024 * 1024);
    pool.release(b);
  });
  bench('acquire 1MB miss (new ArrayBuffer)', () => {
    const p = new RealEsrganBufferPool(0);
    p.acquire(1024 * 1024);
  });
  bench('acquire/release 100MB accumulator (1080p 4x)', () => {
    const bytes = 3 * 7680 * 4320 * 4;
    const b = pool.acquire(bytes);
    pool.release(b);
  });
});
