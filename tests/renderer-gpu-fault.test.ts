import { describe, expect, it, vi } from 'vitest';
import { isGpuFault } from '../src/core/errors';
import { Renderer } from '../src/core/renderer';

interface ScopeErrors { validation?: string; 'out-of-memory'?: string }

function unverifiedRenderer(errors: ScopeErrors) {
  const scopes: (keyof ScopeErrors)[] = [];
  const renderer = Object.create(Renderer.prototype) as any;
  const device = {
    pushErrorScope: vi.fn((filter: keyof ScopeErrors) => { scopes.push(filter); }),
    popErrorScope: vi.fn(async () => {
      const message = errors[scopes.pop()!];
      return message ? { message } : null;
    }),
    createCommandEncoder: () => ({ finish: () => ({}) }),
    queue: { submit: vi.fn(), onSubmittedWorkDone: vi.fn(async () => undefined) },
  };
  Object.assign(renderer, {
    destroyed: false,
    rebuilding: false,
    frameProcessing: false,
    pipelinesUnverified: true,
    firstFrameRendered: false,
    sourceDepthChecked: true,
    shouldSampleStats: () => false,
    frameCallbackId: null,
    pipelines: [],
    onFirstFrameRendered: vi.fn(),
    onError: vi.fn(),
    video: {
      readyState: 4, HAVE_CURRENT_DATA: 2, videoWidth: 640, videoHeight: 360,
    },
    videoFrameTexture: { width: 640, height: 360 },
    device,
    copyCurrentVideoFrame: vi.fn(),
    encodePresentation: vi.fn(),
  });
  return { renderer, device, scopes };
}

describe('renderer GPU faults', () => {
  it.each<ScopeErrors>([
    { validation: 'invalid texture' },
    { 'out-of-memory': 'allocation failed' },
  ])('does not present a first frame that failed with %o', async errors => {
    const { renderer } = unverifiedRenderer(errors);

    await renderer.drainFrames({ mediaTime: 1 });
    await Promise.resolve();

    expect(renderer.onFirstFrameRendered).not.toHaveBeenCalled();
    expect(renderer.onError).toHaveBeenCalledOnce();
    expect(isGpuFault(renderer.onError.mock.calls[0][0])).toBe(true);
  });

  it('presents a clean first frame and checks only that frame', async () => {
    const { renderer, device, scopes } = unverifiedRenderer({});

    await renderer.drainFrames({ mediaTime: 1 });
    await renderer.frameCompletion;
    await renderer.drainFrames({ mediaTime: 2 });

    expect(renderer.onFirstFrameRendered).toHaveBeenCalledOnce();
    expect(renderer.onError).not.toHaveBeenCalled();
    expect(device.queue.submit).toHaveBeenCalledTimes(2);
    expect(device.pushErrorScope).toHaveBeenCalledTimes(2);
    expect(scopes).toEqual([]);
  });

  it('keeps checking until a frame was submitted', async () => {
    const { renderer, device, scopes } = unverifiedRenderer({ validation: 'invalid texture' });
    device.queue.submit.mockImplementationOnce(() => { throw new Error('submit failed'); });

    await renderer.drainFrames({ mediaTime: 1 });
    expect(renderer.onError).not.toHaveBeenCalled();
    expect(scopes).toEqual([]);
    await renderer.drainFrames({ mediaTime: 2 });

    expect(renderer.onError).toHaveBeenCalledOnce();
  });
});
