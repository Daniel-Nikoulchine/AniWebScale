import { afterEach, expect, it, vi } from 'vitest';
import { RealEsrganSessionFactory } from '../src/core/realesrgan-session';
import { RealEsrganRunnerGuard } from '../src/core/realesrgan-runner-guard';
import { RealEsrganInferenceCoordinator } from '../src/core/realesrgan-inference-coordinator';

const runtime = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock('onnxruntime-web', () => ({
  env: { wasm: {} },
  InferenceSession: { create: runtime.create },
  Tensor: class {
    constructor(public type: string, public data: Float32Array, public dims: number[]) {}
  },
}));
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

it('retries a hung fallback build through the real session factory', async () => {
  vi.useFakeTimers();
  runtime.create.mockImplementationOnce(() => new Promise(() => {}));
  const factory = new RealEsrganSessionFactory({
    resolveModelUrl: name => name,
    threading: { numThreads: 1 },
    execution: { preferFloat16: false, preferInt8: false },
  });
  const coordinator = new RealEsrganInferenceCoordinator({
    getRunner: () => null,
    guardInference: task => task(),
    inferenceWidth: 1, inferenceHeight: 1,
  }, (width, height) => factory.createSession('RealEsrganX4', width, height));
  const first = coordinator.runSessionInference(new Float32Array(3), 1, 1).catch(error => error.message);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(await first).toBe('RealESRGAN fallback session build timed out after 30000ms');
  runtime.create.mockResolvedValue({
    inputNames: ['input'], outputNames: ['output'],
    run: async () => ({ output: { data: new Float32Array([1, 2, 3, 4]) } }),
  });
  const second = coordinator.runSessionInference(new Float32Array(3), 1, 1)
    .then(data => ({ ok: true, pixels: Array.from(data) }), error => ({ ok: false, error: error.message }));
  await vi.advanceTimersByTimeAsync(30_000);
  expect(await second).toEqual({ ok: true, pixels: [1, 2, 3, 4] });
});

it('does not let a hung fallback warmup block a failed frame indefinitely', async () => {
  vi.useFakeTimers();
  runtime.create.mockReset().mockImplementation(() => new Promise(() => {}));
  const factory = new RealEsrganSessionFactory({
    resolveModelUrl: name => name,
    threading: { numThreads: 1 },
    execution: { preferFloat16: false, preferInt8: false },
  });
  const coordinator = new RealEsrganInferenceCoordinator({
    getRunner: () => null, guardInference: task => task(),
    inferenceWidth: 1, inferenceHeight: 1,
  }, (width, height) => factory.createSession('RealEsrganX4', width, height));
  const guard = new RealEsrganRunnerGuard({ warmFallback: () => coordinator.ensureFallbackSession().then(() => {}) });
  let state = 'pending';
  void guard.guard(async () => { throw new Error('worker is dead'); })
    .then(() => { state = 'resolved'; }, () => { state = 'rejected'; });
  await vi.advanceTimersByTimeAsync(60_000);
  expect({ state, runnerDead: guard.dead }).toEqual({ state: 'rejected', runnerDead: true });
});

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

it('bounds fallback warmup even when an injected session provider never settles', async () => {
  vi.useFakeTimers();
  const coordinator = new RealEsrganInferenceCoordinator({
    getRunner: () => null, guardInference: task => task(), inferenceWidth: 1, inferenceHeight: 1,
  }, () => new Promise(() => {}));
  const failed = coordinator.ensureFallbackSession().catch(error => error);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(await failed).toMatchObject({ code: 'infer-retry' });
  expect(vi.getTimerCount()).toBe(0);
});
