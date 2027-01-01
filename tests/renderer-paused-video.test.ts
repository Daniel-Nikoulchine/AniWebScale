import { describe, expect, it, vi } from 'vitest';
import { Renderer } from '../src/core/renderer';
import { RendererGpuFaultError } from '../src/core/errors';
import { DeviceRecoveryBudget, MAX_DEVICE_RECOVERIES } from '../src/shared/device-recovery-budget';

function pausedRenderer(): { renderer: any; submit: ReturnType<typeof vi.fn> } {
  const renderer = Object.create(Renderer.prototype) as any;
  const submit = vi.fn();
  Object.assign(renderer, {
    destroyed: false,
    rebuilding: false,
    frameProcessing: false,
    pendingFrame: false,
    latestMetadata: null,
    frameCallbackId: null,
    lastRecoveredGeneration: -1,
    recoveryBudget: new DeviceRecoveryBudget(),
    sourceFormatStale: false,
    firstFrameRendered: true,
    shouldSampleStats: () => false,
    pipelines: [],
    onError: vi.fn(),
    video: {
      paused: true,
      readyState: 4,
      HAVE_CURRENT_DATA: 2,
      videoWidth: 1920,
      videoHeight: 1080,
      requestVideoFrameCallback: vi.fn(() => 1),
      cancelVideoFrameCallback: vi.fn(),
    },
    videoFrameTexture: { width: 1920, height: 1080 },
    device: {
      destroy: vi.fn(),
      createCommandEncoder: () => ({ finish: () => ({}) }),
      queue: { submit, onSubmittedWorkDone: async () => undefined },
    },
    copyCurrentVideoFrame: vi.fn(),
    encodePresentation: vi.fn(),
    createDevice: vi.fn(async () => undefined),
    configureContext: vi.fn(),
    destroyPresentation: vi.fn(),
    initializePresentation: vi.fn(async () => undefined),
    commitPipelineGeneration: vi.fn(async () => undefined),
    detectSourceTextureFormat: async () => 'rgba8unorm',
    createSourceTexture: vi.fn(() => {
      renderer.videoFrameTexture = {
        width: Math.max(1, renderer.video.videoWidth),
        height: Math.max(1, renderer.video.videoHeight),
      };
    }),
  });
  return { renderer, submit };
}

describe('renderer with a paused video', () => {
  it('redraws the current frame after recovering a lost device', async () => {
    const { renderer, submit } = pausedRenderer();

    await renderer.recoverDevice('device lost', 1);

    expect(submit).toHaveBeenCalledOnce();
    expect(renderer.onError).not.toHaveBeenCalled();
    expect(renderer.rebuilding).toBe(false);
    expect(renderer.frameProcessing).toBe(false);
    expect(renderer.video.requestVideoFrameCallback).toHaveBeenCalledOnce();
  });

  it('reports a GPU fault instead of recovering from repeated device losses forever', async () => {
    const { renderer } = pausedRenderer();

    for (let generation = 1; generation <= MAX_DEVICE_RECOVERIES + 1; generation += 1) {
      await renderer.recoverDevice('driver reset', generation);
    }

    expect(renderer.createDevice).toHaveBeenCalledTimes(MAX_DEVICE_RECOVERIES);
    expect(renderer.onError).toHaveBeenCalledExactlyOnceWith(expect.any(RendererGpuFaultError));
  });

  it('draws the frame that announced a new source size', async () => {
    const { renderer, submit } = pausedRenderer();
    renderer.videoFrameTexture = { width: 640, height: 360 };

    await renderer.drainFrames({ mediaTime: 1 });

    expect(renderer.commitPipelineGeneration).toHaveBeenCalledOnce();
    expect(submit).toHaveBeenCalledOnce();
  });

  it('does not loop or draw while the source has no picture', async () => {
    const { renderer, submit } = pausedRenderer();
    Object.assign(renderer.video, { videoWidth: 0, videoHeight: 0 });

    await renderer.drainFrames({ mediaTime: 1 });

    expect(renderer.commitPipelineGeneration).toHaveBeenCalledOnce();
    expect(submit).not.toHaveBeenCalled();
  });
});
