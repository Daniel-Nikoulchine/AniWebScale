import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRealEsrganBrowserSession } from '../src/core/realesrgan-browser-setup';

const runtime = vi.hoisted(() => ({
  env: { wasm: { numThreads: 0 } },
  create: vi.fn(async (_url: string, _options: unknown) => ({ inputNames: ['input'], outputNames: ['output'] })),
}));
vi.mock('onnxruntime-web', () => ({
  env: runtime.env,
  InferenceSession: { create: runtime.create },
}));
afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe('createRealEsrganBrowserSession', () => {
  it('builds a session factory with the auto precision policy', () => {
    const factory = createRealEsrganBrowserSession({
      resolveModelUrl: fileName => `ext://${fileName}`,
      modelAssetExists: async () => false,
      cores: 32,
    });
    expect(factory.execution).toEqual({ preferFloat16: false, preferInt8: true });
  });

  it('creates a shape-pinned session without chrome or navigator', async () => {
    vi.stubGlobal('chrome', undefined);
    vi.stubGlobal('navigator', undefined);
    const factory = createRealEsrganBrowserSession({
      resolveModelUrl: fileName => fileName,
      modelAssetExists: async () => false,
      cores: 1,
    });
    const session = await factory.createSession('RealEsrganX4', 64, 32);
    expect(session.inputNames).toEqual(['input']);
    expect(runtime.env.wasm.numThreads).toBe(1);
    expect(runtime.create).toHaveBeenCalledWith('RealESR-AnimeVideo-v3_x4.onnx', expect.objectContaining({
      executionProviders: ['webgpu', 'wasm'],
      freeDimensionOverrides: expect.objectContaining({ height: 32, width: 64 }),
    }));
  });
});
