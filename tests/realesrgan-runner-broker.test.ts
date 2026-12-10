import { describe, expect, it, vi } from 'vitest';
import {
  NATIVE_RUNNER_RETRY_COOLDOWN_MS,
  RealEsrganRunnerBroker,
  shouldRetryNativeRunner,
  type RealEsrganInferenceRunner,
} from '../src/core/realesrgan-runner-broker';

describe('shouldRetryNativeRunner', () => {
  it('never retries without a recorded miss', () => {
    expect(shouldRetryNativeRunner(0, 1_000_000)).toBe(false);
  });

  it('retries only after the cooldown', () => {
    const missAt = 100_000;
    expect(shouldRetryNativeRunner(missAt, missAt + NATIVE_RUNNER_RETRY_COOLDOWN_MS - 1)).toBe(false);
    expect(shouldRetryNativeRunner(missAt, missAt + NATIVE_RUNNER_RETRY_COOLDOWN_MS)).toBe(true);
    expect(shouldRetryNativeRunner(missAt, missAt + NATIVE_RUNNER_RETRY_COOLDOWN_MS + 60_000)).toBe(true);
  });

  it('ignores clock skew backwards', () => {
    expect(shouldRetryNativeRunner(200_000, 100_000)).toBe(false);
  });
});

function fakeRunner(tag: string): RealEsrganInferenceRunner {
  return {
    kind: tag.startsWith('native') ? 'native' : 'worker',
    runFrame: async () => ({ data: new Uint8Array([255, 0, 0, 255]), width: 1, height: 1 }),
  };
}

interface Harness {
  broker: RealEsrganRunnerBroker;
  nativeCalls: string[];
  storage: Map<string, unknown>;
  now: { t: number };
  worker: RealEsrganInferenceRunner | null;
  native: RealEsrganInferenceRunner | null;
}

function makeHarness(options: {
  native?: Array<RealEsrganInferenceRunner | null>;
  worker?: RealEsrganInferenceRunner | null;
  wgpu?: RealEsrganInferenceRunner | null;
  e2eOverrides?: boolean;
} = {}): Harness {
  const nativeQueue = [...(options.native ?? [fakeRunner('native')])];
  const native = nativeQueue[0] ?? null;
  const worker = 'worker' in options ? options.worker! : fakeRunner('worker');
  const nativeCalls: string[] = [];
  const storage = new Map<string, unknown>();
  const now = { t: 1_000_000 };
  let workerCreated = false;
  const broker = new RealEsrganRunnerBroker(
    {
      readStorageKey: async (key: string) => storage.get(key),
      now: () => now.t,
      createNativeRunner: async (engine) => {
        nativeCalls.push(engine);
        return nativeQueue.length > 0 ? nativeQueue.shift()! : null;
      },
      createWorkerRunner: async () => {
        if (workerCreated) return worker === null ? null : { ...worker };
        workerCreated = true;
        return worker;
      },
      ...('wgpu' in options
        ? {
          createWgslRunner: async () => {
            const wgpu = options.wgpu ?? null;
            return wgpu === null ? null : { ...wgpu };
          },
        }
        : {}),
    },
    options.e2eOverrides ?? false,
  );
  return { broker, nativeCalls, storage, now, native, worker };
}

describe('RealEsrganRunnerBroker', () => {
  it('prefers native and caches it (one handshake)', async () => {
    const h = makeHarness();
    const first = await h.broker.resolveRunner();
    const second = await h.broker.resolveRunner();
    expect(first).toBe(h.native);
    expect(second).toBe(first);
    expect(h.nativeCalls).toEqual(['ncnn']);
  });

  it('falls back to the worker when native is missing', async () => {
    const h = makeHarness({ native: [null] });
    const runner = await h.broker.resolveRunner();
    expect(runner).toBe(h.worker);
  });

  it('pins the miss inside the cooldown, retries after it', async () => {
    const recovered = fakeRunner('native-warm');
    const h = makeHarness({ native: [null, recovered] });
    expect(await h.broker.resolveRunner()).toBe(h.worker);
    expect(h.nativeCalls).toEqual(['ncnn']);
    h.now.t += NATIVE_RUNNER_RETRY_COOLDOWN_MS - 1;
    expect(await h.broker.resolveRunner()).toBe(h.worker);
    expect(h.nativeCalls).toEqual(['ncnn']);
    h.now.t += 1;
    const runner = await h.broker.resolveRunner();
    expect(runner).toBe(recovered);
    expect(h.nativeCalls).toEqual(['ncnn', 'ncnn']);
  });

  it('markRunnerDead drops the cached native runner; worker serves, then native retries after cooldown', async () => {
    const native = fakeRunner('native');
    const recovered = fakeRunner('native-2');
    const h = makeHarness({ native: [native, recovered] });
    const first = await h.broker.resolveRunner();
    expect(first).toBe(native);

    await h.broker.markRunnerDead(native);
    const duringCooldown = await h.broker.resolveRunner();
    expect(duringCooldown).toBe(h.worker);
    expect(h.nativeCalls).toEqual(['ncnn']);

    h.now.t += NATIVE_RUNNER_RETRY_COOLDOWN_MS;
    expect(await h.broker.resolveRunner()).toBe(recovered);
    expect(h.nativeCalls).toEqual(['ncnn', 'ncnn']);
  });

  it('markRunnerDead drops the cached worker runner so it respawns fresh', async () => {
    const h = makeHarness({ native: [null] });
    const first = await h.broker.resolveRunner();
    await h.broker.markRunnerDead(first!);
    const second = await h.broker.resolveRunner();
    expect(first).toBe(h.worker);
    expect(second).not.toBe(first);
    expect(await second!.runFrame('model', null, 1, 1, new Float32Array(3)))
      .toEqual({ data: new Uint8Array([255, 0, 0, 255]), width: 1, height: 1 });
  });

  it('prefers the wgpu runner over the worker when native is missing', async () => {
    const wgpu = fakeRunner('wgpu');
    const h = makeHarness({ native: [null], wgpu });
    const runner = await h.broker.resolveRunner();
    expect(runner).not.toBe(h.worker);
    expect(runner?.kind).toBe('worker');
    expect(await runner!.runFrame('model', null, 1, 1, new Float32Array(3)))
      .toEqual({ data: new Uint8Array([255, 0, 0, 255]), width: 1, height: 1 });
  });

  it('markRunnerDead drops the cached wgpu runner so it respawns fresh', async () => {
    const wgpu = fakeRunner('wgpu');
    const h = makeHarness({ native: [null], wgpu });
    const first = await h.broker.resolveRunner();
    await h.broker.markRunnerDead(first!);
    const second = await h.broker.resolveRunner();
    expect(second).not.toBe(first);
    expect(second).not.toBe(h.worker);
  });

  it('resolves null when neither runner exists', async () => {
    const h = makeHarness({ native: [null], worker: null });
    expect(await h.broker.resolveRunner()).toBeNull();
  });

  it('reads the vulkanSrvgg engine flag from storage', async () => {
    const h = makeHarness();
    h.storage.set('vulkanSrvgg', true);
    await h.broker.resolveRunner();
    expect(h.nativeCalls).toEqual(['srvgg']);
  });

  it('e2eForceWorker skips native entirely when overrides are on', async () => {
    const h = makeHarness({ e2eOverrides: true });
    h.storage.set('e2eForceWorker', true);
    const runner = await h.broker.resolveRunner();
    expect(runner).toBe(h.worker);
    expect(h.nativeCalls).toEqual([]);
  });

  it('e2eForceWorker is ignored without overrides (production shape)', async () => {
    const h = makeHarness({ e2eOverrides: false });
    h.storage.set('e2eForceWorker', true);
    await h.broker.resolveRunner();
    expect(h.nativeCalls).toEqual(['ncnn']);
  });

  it('survives throwing storage', async () => {
    const native = fakeRunner('native');
    const broker = new RealEsrganRunnerBroker({
      readStorageKey: async () => { throw new Error('no storage'); },
      createNativeRunner: async () => native,
      createWorkerRunner: async () => fakeRunner('worker'),
    }, false);
    expect(await broker.resolveRunner()).toBe(native);
  });

  it('surfaces worker creation through the seam', async () => {
    const worker = fakeRunner('worker');
    const createWorkerRunner = vi.fn(async () => worker);
    const broker = new RealEsrganRunnerBroker({ createWorkerRunner, createNativeRunner: async () => null }, false);
    expect(await broker.resolveRunner()).toBe(worker);
    expect(await broker.resolveRunner()).toBe(worker);
    expect(createWorkerRunner).toHaveBeenCalledTimes(1);
    expect(createWorkerRunner).toHaveBeenCalledWith(expect.stringContaining('pixels.wasm'));
  });
});
