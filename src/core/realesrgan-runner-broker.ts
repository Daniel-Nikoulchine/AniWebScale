import { E2E_KNOBS } from '../shared/realesrgan-e2e-knobs';
import { RealEsrganNativeVulkanClient } from './realesrgan-native-vulkan-client';
import { RealEsrganWgslRunner } from './realesrgan-wgpu-runner';
import type { RealEsrganInferenceRunner } from './realesrgan-runner';

export type { RealEsrganInferenceRunner };

function e2eStorageKey(env: string, fallback: string): string {
  return E2E_KNOBS.find(knob => knob.env === env)?.storage ?? fallback;
}
const E2E_FORCE_WGPU_STORAGE_KEY = e2eStorageKey('E2E_FORCE_WGPU', 'e2eForceWgpu');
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
  createWgslRunner?: (device?: GPUDevice) => Promise<RealEsrganInferenceRunner | null>;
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
  private readonly createWgslRunner: (device?: GPUDevice) => Promise<RealEsrganInferenceRunner | null>;
  private readonly e2eOverrides: boolean;
  private nativePromise: Promise<RealEsrganInferenceRunner | null> | null = null;
  private wgpuDevice: GPUDevice | undefined;
  private wgpuPromise: Promise<RealEsrganInferenceRunner | null> | null = null;
  private nativeMissAt = 0;

  constructor(primitives: RealEsrganBrokerPrimitives = {}, e2eOverrides?: boolean) {
    this.readStorageKey = primitives.readStorageKey;
    this.now = primitives.now ?? Date.now;
    this.createNativeRunner = primitives.createNativeRunner
      ?? ((engine) => RealEsrganNativeVulkanClient.create({ engine }));
    this.createWgslRunner = primitives.createWgslRunner
      ?? (device => RealEsrganWgslRunner.create({ device }));
    this.e2eOverrides = e2eOverrides
      ?? (typeof __ANIME4K_E2E__ !== 'undefined' && __ANIME4K_E2E__);
  }

  async resolveRunner(device?: GPUDevice): Promise<RealEsrganInferenceRunner | null> {
    if (this.e2eOverrides && await readFlag(this.readStorageKey, E2E_FORCE_WGPU_STORAGE_KEY)) {
      return this.getWgslRunner(device);
    }
    const native = await this.getNativeRunner();
    if (native) return native;
    return this.getWgslRunner(device);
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

  private getWgslRunner(device?: GPUDevice): Promise<RealEsrganInferenceRunner | null> {
    if (!this.wgpuPromise || this.wgpuDevice !== device) {
      const previous = this.wgpuPromise;
      if (previous) void previous.then(runner => runner?.destroy?.(), () => undefined);
      this.wgpuDevice = device;
      const attempt = this.createWgslRunner(device).then(
        runner => {
          if (!runner && this.wgpuPromise === attempt) this.wgpuPromise = null;
          return runner;
        },
        error => {
          if (this.wgpuPromise === attempt) this.wgpuPromise = null;
          throw error;
        },
      );
      this.wgpuPromise = attempt;
    }
    return this.wgpuPromise;
  }

  markRunnerDead(deadRunner: RealEsrganInferenceRunner): Promise<void> {
    return (async () => {
      if (this.nativePromise && await this.nativePromise.then(r => r === deadRunner, () => false)) {
        this.nativePromise = null;
        this.nativeMissAt = this.now();
      }
      const attempt = this.wgpuPromise;
      if (attempt && await attempt.then(r => r === deadRunner, () => false) && this.wgpuPromise === attempt) {
        this.wgpuPromise = null;
        deadRunner.destroy?.();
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
