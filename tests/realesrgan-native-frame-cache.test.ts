import { describe, expect, it, vi } from 'vitest';
import { NativeFrameCache } from '../src/core/realesrgan-native-frame-cache';

function result(width = 33, height = 17) {
  return { data: new Uint8Array(width * height * 4), width, height };
}

function setup() {
  const cache = new NativeFrameCache();
  const input = new Uint8Array(33 * 17 * 4);
  const infer = vi.fn(async () => result());
  const run = (frame = input) => cache.run(frame, 33, 17, 33, 17, infer);
  return { cache, input, infer, run };
}

describe('RealESRGAN native frame reuse', () => {
  it('matches complete frames despite buffer reuse and evicts the least recently used frame', async () => {
    const { input, infer, run } = setup();
    const a = await run();
    input[7] = 1;
    const b = await run();
    input[input.length - 1] = 2;
    const c = await run();
    expect(new Set([a, b, c]).size).toBe(3);
    expect(await run(new Uint8Array(input.length))).toBe(a);
    input[input.length - 1] = 0;
    expect(await run(input.slice())).toBe(b);
    input[0] = 4;
    await run();
    input[0] = 0;
    input[input.length - 1] = 2;
    expect(await run()).not.toBe(c);
    expect(infer).toHaveBeenCalledTimes(5);
  });

  it('shares pending work and retries a failed or malformed result', async () => {
    const { infer, run } = setup();
    infer.mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce(result(1, 1));
    const pending = run();
    expect(run()).toBe(pending);
    await expect(pending).rejects.toThrow('timeout');
    expect((await run()).width).toBe(1);
    expect((await run()).width).toBe(33);
    expect(infer).toHaveBeenCalledTimes(3);
  });

  it('invalidates on input and target changes and on teardown', async () => {
    const { cache, input, infer, run } = setup();
    await run();
    await cache.run(input, 17, 33, 33, 17, infer);
    await cache.run(input, 17, 33, 17, 33, infer);
    await run();
    cache.clear();
    await run();
    expect(infer).toHaveBeenCalledTimes(5);
  });

  it('bypasses oversized outputs', async () => {
    const { cache, input, infer } = setup();
    const large = () => cache.run(input, 33, 17, 4096, 2160, infer);
    expect(large()).not.toBe(large());
    expect(infer).toHaveBeenCalledTimes(2);
  });
});
