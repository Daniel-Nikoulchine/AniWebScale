import { afterEach, expect, it, vi } from 'vitest';
import { RealEsrganSessionFactory } from '../src/core/realesrgan-session';

const runtime = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock('onnxruntime-web', () => ({
  env: { wasm: {} },
  InferenceSession: { create: runtime.create },
  Tensor: class {
    constructor(public type: string, public data: Float32Array, public dims: number[]) {}
  },
}));
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

it('releases a session completed after its deadline without displacing the retry', async () => {
  vi.useFakeTimers();
  const lateSession = { release: vi.fn(async () => {}) };
  let finishLate!: (session: typeof lateSession) => void;
  runtime.create.mockReset().mockImplementationOnce(() => new Promise(resolve => { finishLate = resolve; }));
  const factory = new RealEsrganSessionFactory({
    resolveModelUrl: name => name, threading: { numThreads: 1 },
    execution: { preferFloat16: false, preferInt8: false },
  });
  const failed = factory.createSession('RealEsrganX4', 1, 1).catch(error => error);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(await failed).toMatchObject({ code: 'infer-retry' });
  const replacement = { release: vi.fn(async () => {}) };
  runtime.create.mockResolvedValue(replacement);
  await expect(factory.createSession('RealEsrganX4', 1, 1)).resolves.toBe(replacement);
  finishLate(lateSession);
  await vi.advanceTimersByTimeAsync(0);
  expect(lateSession.release).toHaveBeenCalledOnce();
  expect(replacement.release).not.toHaveBeenCalled();
  await expect(factory.createSession('RealEsrganX4', 1, 1)).resolves.toBe(replacement);
  expect(runtime.create).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
});
