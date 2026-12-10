import { REALESRGAN_PIXELS_WASM_CHUNK } from '../shared/realesrgan-models';
import { E2E_KNOBS } from '../shared/realesrgan-e2e-knobs';
import { RealEsrganWorkerClient } from './realesrgan-worker-client';
import { RealEsrganNativeVulkanClient } from './realesrgan-native-vulkan-client';
import { RealEsrganWgslRunner } from './realesrgan-wgpu-runner';
import type { RealEsrganInferenceRunner } from './realesrgan-runner';

export type { RealEsrganInferenceRunner };

function e2eStorageKey(env: string, fallback: string): string {
  return E2E_KNOBS.find(knob => knob.env === env)?.storage ?? fallback;
}
const E2E_FORCE_WORKER_STORAGE_KEY = e2eStorageKey('E2E_FORCE_WORKER', 'e2eForceWorker');
const E2E_VULKAN_SRVGG_STORAGE_KEY = e2eStorageKey('E2E_VULKAN_SRVGG', 'vulkanSrvgg');

export const NATIVE_RUNNER_RETRY_COOLDOWN_MS = 30_000;

export function shouldRetryNativeRunner(missAt: number, now: number): boolean {
  return missAt > 0 && now - missAt >= NATIVE_RUNNER_RETRY_COOLDOWN_MS;
}

type RealEsrganNativeEngine = 'ncnn' | 'srvgg';

interface RealEsrganBrokerPrimitives {
  readStorageKey?: (key: string) => Promise<unknown>;
  now?: () => number;
  createNativeRunner?: (engine: RealEsrganNativeEngine) => Promise<RealEsrganInferenceRunner | null>;
  createWorkerRunner?: (pixelsWasmPath: string, verboseLogging?: boolean) => Promise<RealEsrganInferenceRunner | null>;
  createWgslRunner?: () => Promise<RealEsrganInferenceRunner | null>;
}

async function readFlag(
  readStorageKey: ((key: string) => Promise<unknown>) | undefined,
  key: string,
): Promise<boolean> {
  if (!readStorageKey) return false;
  try {
    return (await readStorageKey(key)) === true;
  } catch {
    return false;
  }
}

export class RealEsrganRunnerBroker {
  private readonly readStorageKey?: ((key: string) => Promise<unknown>) | undefined;
  private readonly now: () => number;
  private readonly createNativeRunner: (engine: RealEsrganNativeEngine) => Promise<RealEsrganInferenceRunner | null>;
  private readonly createWorkerRunner: (pixelsWasmPath: string, verboseLogging?: boolean) => Promise<RealEsrganInferenceRunner | null>;
  private readonly createWgslRunner: () => Promise<RealEsrganInferenceRunner | null>;
  private readonly e2eOverrides: boolean;
  private nativePromise: Promise<RealEsrganInferenceRunner | null> | null = null;
  private workerPromise: Promise<RealEsrganInferenceRunner | null> | null = null;
  private wgpuPromise: Promise<RealEsrganInferenceRunner | null> | null = null;
  private nativeMissAt = 0;

  constructor(primitives: RealEsrganBrokerPrimitives = {}, e2eOverrides?: boolean) {
    this.readStorageKey = primitives.readStorageKey;
    this.now = primitives.now ?? Date.now;
    this.createNativeRunner = primitives.createNativeRunner
      ?? ((engine) => RealEsrganNativeVulkanClient.create({ engine }));
    this.createWorkerRunner = primitives.createWorkerRunner
      ?? ((pixelsWasmPath, verboseLogging) => RealEsrganWorkerClient.create({
        pixelsWasmPath,
        maxConcurrentRequests: 1,
        ...(verboseLogging ? { verboseLogging: true } : {}),
      }));
    this.createWgslRunner = primitives.createWgslRunner
      ?? (() => RealEsrganWgslRunner.create());
    this.e2eOverrides = e2eOverrides
      ?? (typeof __ANIME4K_E2E__ !== 'undefined' && __ANIME4K_E2E__);
  }

  async resolveRunner(): Promise<RealEsrganInferenceRunner | null> {
    if (this.e2eOverrides && await readFlag(this.readStorageKey, E2E_FORCE_WORKER_STORAGE_KEY)) {
      return this.getWorkerRunner();
    }
    const native = await this.getNativeRunner();
    if (native) return native;
    const wgpu = await this.getWgslRunner();
    if (wgpu) return wgpu;
    return this.getWorkerRunner();
  }

  private getNativeRunner(): Promise<RealEsrganInferenceRunner | null> {
    if (this.nativePromise === null && this.nativeMissAt > 0
        && !shouldRetryNativeRunner(this.nativeMissAt, this.now())) {
      return Promise.resolve(null);
    }
    if (!this.nativePromise || shouldRetryNativeRunner(this.nativeMissAt, this.now())) {
      this.nativeMissAt = 0;
      this.nativePromise = (async () => {
        const engine: RealEsrganNativeEngine = await readFlag(this.readStorageKey, E2E_VULKAN_SRVGG_STORAGE_KEY)
          ? 'srvgg'
          : 'ncnn';
        const runner = await this.createNativeRunner(engine);
        if (!runner) this.nativeMissAt = this.now();
        return runner;
      })();
    }
    return this.nativePromise;
  }

  private getWgslRunner(): Promise<RealEsrganInferenceRunner | null> {
    if (!this.wgpuPromise) {
      const attempt = this.createWgslRunner();
      this.wgpuPromise = attempt.then(
        runner => {
          if (!runner) this.wgpuPromise = null;
          return runner;
        },
        error => {
          this.wgpuPromise = null;
          throw error;
        },
      );
    }
    return this.wgpuPromise;
  }

  private getWorkerRunner(): Promise<RealEsrganInferenceRunner | null> {
    if (!this.workerPromise) {
      const attempt = (async () => {
        const verboseLogging = await readFlag(this.readStorageKey, 'verboseLogging');
        return verboseLogging
          ? this.createWorkerRunner(REALESRGAN_PIXELS_WASM_CHUNK, true)
          : this.createWorkerRunner(REALESRGAN_PIXELS_WASM_CHUNK);
      })();
      this.workerPromise = attempt.then(
        runner => {
          if (!runner) this.workerPromise = null;
          return runner;
        },
        error => {
          this.workerPromise = null;
          throw error;
        },
      );
    }
    return this.workerPromise;
  }

  markRunnerDead(deadRunner: RealEsrganInferenceRunner): Promise<void> {
    return (async () => {
      if (this.nativePromise && await this.nativePromise.then(r => r === deadRunner, () => false)) {
        this.nativePromise = null;
        this.nativeMissAt = this.now();
      }
      if (this.workerPromise && await this.workerPromise.then(r => r === deadRunner, () => false)) {
        this.workerPromise = null;
      }
      if (this.wgpuPromise && await this.wgpuPromise.then(r => r === deadRunner, () => false)) {
        this.wgpuPromise = null;
      }
    })();
  }
}

export function createProductionBroker(): RealEsrganRunnerBroker {
  return new RealEsrganRunnerBroker({
    readStorageKey: async (key: string) => {
      const stored = await chrome.storage.local.get<Record<string, unknown>>(key);
      return stored[key];
    },
  });
}
