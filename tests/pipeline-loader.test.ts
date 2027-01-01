import { describe, expect, it, vi } from 'vitest';

vi.mock('onnxruntime-web', () => {
  throw new Error('ORT unavailable in this environment');
});

describe('pipeline-loader RealESRGAN degradation', () => {
  it('resolves a pipeline class when the ORT runtime cannot load', async () => {
    const { loadPipelineConstructor } = await import('../src/core/pipeline-loader');
    const Constructor = await loadPipelineConstructor('RealEsrganX4');
    expect(typeof Constructor).toBe('function');
  });

  it('returns null for unknown classes without throwing', async () => {
    const { loadPipelineConstructor } = await import('../src/core/pipeline-loader');
    await expect(loadPipelineConstructor('NoSuchKernel')).resolves.toBeNull();
  });
});

describe('pipeline-loader RealESRGAN chunk failure', () => {
  it('loads the runtime again after a failed first attempt', async () => {
    vi.resetModules();
    const createProductionBroker = vi.fn()
      .mockImplementationOnce(() => { throw new Error('chunk failed'); })
      .mockReturnValue({ resolveRunner: async () => null, markRunnerDead: () => undefined });
    vi.doMock('../src/core/realesrgan-runner-broker', () => ({ createProductionBroker }));
    const { loadPipelineConstructor } = await import('../src/core/pipeline-loader');
    await expect(loadPipelineConstructor('RealEsrganX4')).rejects.toThrow('chunk failed');
    await expect(loadPipelineConstructor('RealEsrganX4')).resolves.toBeTypeOf('function');
    vi.doUnmock('../src/core/realesrgan-runner-broker');
  });
});
