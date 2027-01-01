import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRealEsrganPipelineClass } from '../src/core/realesrgan-pipeline';
import { RealEsrganTextureFrame } from '../src/core/realesrgan-texture-frame';
import { planReadback } from '../src/shared/realesrgan-readback';
import type { RealEsrganModelAssets } from '../src/core/realesrgan-model-assets';
import type { RealEsrganFrameResult, RealEsrganInferenceRunner } from '../src/core/realesrgan-runner';
import type { RealEsrganStagingClaim } from '../src/core/realesrgan-staging-slots';

const RESULT: RealEsrganFrameResult = {
  data: new Uint8Array(4),
  width: 2,
  height: 2,
};

function makeTexture(width: number, height: number): GPUTexture {
  return {
    width,
    height,
    format: 'rgba8unorm',
    createView: vi.fn(() => ({})),
    destroy: vi.fn(),
  } as unknown as GPUTexture;
}

function makeFakeDevice() {
  return {
    createBindGroupLayout: vi.fn(() => ({})),
    createBindGroup: vi.fn(() => ({})),
    createPipelineLayout: vi.fn(() => ({})),
    createRenderPipeline: vi.fn(() => ({})),
    createComputePipeline: vi.fn(() => ({ getBindGroupLayout: vi.fn(() => ({})) })),
    createShaderModule: vi.fn(() => ({})),
    createSampler: vi.fn(() => ({})),
    createTexture: vi.fn((descriptor: GPUTextureDescriptor) => {
      const size = descriptor.size as [number, number, number];
      return makeTexture(size[0], size[1]);
    }),
    createBuffer: vi.fn((descriptor: GPUBufferDescriptor) => ({
      label: descriptor.label,
      mapAsync: vi.fn(() => new Promise<never>(() => undefined)),
      getMappedRange: vi.fn(() => new ArrayBuffer(descriptor.size)),
      unmap: vi.fn(),
      destroy: vi.fn(),
    })),
    pushErrorScope: vi.fn(),
    popErrorScope: vi.fn(() => Promise.resolve(null)),
    queue: {
      writeTexture: vi.fn(),
      writeBuffer: vi.fn(),
      submit: vi.fn(),
      onSubmittedWorkDone: vi.fn(() => Promise.resolve()),
    },
  };
}

function makeModelAssets(): RealEsrganModelAssets {
  return {
    dynamicUrl: 'models/dynamic.onnx',
  };
}

interface BuildOptions {
  width?: number;
  height?: number;
  runner?: RealEsrganInferenceRunner | null;
  modelAssets?: RealEsrganModelAssets | null;
  onRunnerDead?: (runner: RealEsrganInferenceRunner) => unknown;
}

function buildPipeline(options: BuildOptions = {}): any {
  const width = options.width ?? 32;
  const height = options.height ?? 32;
  const runner = options.runner ?? null;
  const binding = runner
    ? {
      runner,
      modelAssets: options.modelAssets ?? makeModelAssets(),
      onRunnerDead: options.onRunnerDead,
    }
    : null;
  const Ctor = createRealEsrganPipelineClass(binding);
  return new Ctor({
    device: makeFakeDevice() as unknown as GPUDevice,
    inputTexture: makeTexture(width, height),
  });
}

function makeClaim(byteLength: number): RealEsrganStagingClaim {
  const bytes = new Uint8Array(byteLength);
  for (let i = 0; i < bytes.length; i += 1) bytes[i] = (i * 7) % 251;
  return {
    index: 0,
    buffer: {
      mapAsync: vi.fn(() => Promise.resolve()),
      getMappedRange: vi.fn(() => bytes.buffer),
      unmap: vi.fn(),
    } as unknown as GPUBuffer,
  };
}

beforeEach(() => {
  vi.stubGlobal('GPUTextureUsage', {
    RENDER_ATTACHMENT: 1,
    COPY_SRC: 2,
    COPY_DST: 4,
    TEXTURE_BINDING: 8,
    STORAGE_BINDING: 16,
  });
  vi.stubGlobal('GPUBufferUsage', { COPY_DST: 1, MAP_READ: 2, STORAGE: 4, UNIFORM: 8 });
  vi.stubGlobal('GPUShaderStage', { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 });
  vi.stubGlobal('GPUMapMode', { READ: 1 });
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('pipeline inference paths', () => {
  it('releases the scan slot after submission but waits for presentation before planning the next update', async () => {
    const pipeline = buildPipeline();
    const crop = { x: 0, y: 0, width: 32, height: 32 };
    let complete!: () => void;
    const gpu = new Promise<void>(resolve => { complete = resolve; });
    const texture = {
      pixels: {},
      plan: vi.fn().mockReturnValueOnce({ crop, changed: crop }).mockReturnValue(null),
      markPresented: vi.fn(),
    };
    pipeline.firstResultLanded = true;
    pipeline.runner = {
      runTexture: vi.fn((_pixels, _output, _crop, _changed, submitted) => {
        submitted();
        return gpu;
      }),
    };
    await pipeline.submitTextureFrame(texture, makeClaim(RealEsrganTextureFrame.readbackBytes), 2);
    expect(texture.markPresented).not.toHaveBeenCalled();
    const next = makeClaim(RealEsrganTextureFrame.readbackBytes);
    const pending = pipeline.submitTextureFrame(texture, next, 3);
    await vi.waitFor(() => expect(next.buffer.unmap).toHaveBeenCalledOnce());
    expect(texture.plan).toHaveBeenCalledOnce();
    complete();
    await pending;
    expect(texture.markPresented).toHaveBeenCalledWith(crop);
    expect(texture.plan).toHaveBeenCalledTimes(2);
    expect(pipeline.runner.runTexture).toHaveBeenCalledOnce();
  });

  it('does not dispatch a pending scan to a runner that failed after submission', async () => {
    const pipeline = buildPipeline();
    const crop = { x: 0, y: 0, width: 32, height: 32 };
    const texture = { pixels: {}, plan: vi.fn(() => ({ crop, changed: crop })), markPresented: vi.fn() };
    let fail!: (error: Error) => void;
    const gpu = new Promise<void>((_, reject) => { fail = reject; });
    const runTexture = vi.fn((_pixels, _output, _crop, _changed, submitted) => {
      submitted();
      return gpu;
    });
    pipeline.runner = { runTexture };
    pipeline.firstResultLanded = true;
    await pipeline.submitTextureFrame(texture, makeClaim(RealEsrganTextureFrame.readbackBytes), 2);
    const pending = pipeline.submitTextureFrame(texture, makeClaim(RealEsrganTextureFrame.readbackBytes), 3);
    fail(new Error('GPU submission failed'));
    await pending;
    expect(runTexture).toHaveBeenCalledOnce();
    expect(texture.markPresented).toHaveBeenCalledWith(null);
    expect(pipeline.inferenceErrors).toBe(1);
  });

  it('uses the texture path only at or below the runner texture pixel limit', () => {
    const runner = {
      runFrame: vi.fn(async () => RESULT),
      runTexture: vi.fn(async () => undefined),
      maxTexturePixels: 2048,
    };
    const small = buildPipeline({ width: 32, height: 32, runner });
    expect(small.textureFrame).not.toBeNull();
    const large = buildPipeline({ width: 64, height: 64, runner });
    expect(large.textureFrame).toBeNull();
  });

  it('runWorkerInference delegates to the runner through the guard', async () => {
    const runFrame = vi.fn(async () => RESULT);
    const pipeline = buildPipeline({ runner: { runFrame } });
    const input = new Float32Array(3 * 8 * 8);

    await expect(pipeline.runWorkerInference('u', 'u-fp16', input, 8, 8, 0, 0)).resolves.toBe(RESULT);
    expect(runFrame).toHaveBeenCalledWith('u', 'u-fp16', 8, 8, input, 0, 0);
  });

  it('runWorkerInference throws without a runner', async () => {
    const pipeline = buildPipeline();
    await expect(pipeline.runWorkerInference('u', null, new Float32Array(3), 1, 1, 0, 0))
      .rejects.toThrow('RealESRGAN runner binding is unavailable.');
  });

  it('runNativeRgbaFrame delegates to the RGBA fast path only when offered', async () => {
    const runFrameRgba = vi.fn(async () => RESULT);
    const pipeline = buildPipeline({ runner: { runFrame: vi.fn(async () => RESULT), runFrameRgba } });
    const rgba = new Uint8Array(4);
    await expect(pipeline.runNativeRgbaFrame('u', rgba, 8, 8, 0, 0)).resolves.toBe(RESULT);
    expect(runFrameRgba).toHaveBeenCalledWith('u', 8, 8, rgba, 0, 0);

    const plain = buildPipeline({ runner: { runFrame: vi.fn(async () => RESULT) } });
    await expect(plain.runNativeRgbaFrame('u', rgba, 8, 8, 0, 0))
      .rejects.toThrow('RealESRGAN RGBA runner binding is unavailable.');
  });

  it('runWorkerRgbaFrame delegates to the worker RGBA input lane only when offered', async () => {
    const runFrameRgbaInput = vi.fn(async () => RESULT);
    const pipeline = buildPipeline({
      runner: { kind: 'worker', runFrame: vi.fn(async () => RESULT), runFrameRgbaInput },
    });
    const rgba = new Uint8Array(4);
    await expect(pipeline.runWorkerRgbaFrame('u', 'u-fp16', rgba, 8, 8, 0, 0)).resolves.toBe(RESULT);
    expect(runFrameRgbaInput).toHaveBeenCalledWith('u', 'u-fp16', 8, 8, rgba, 0, 0);

    const plain = buildPipeline({ runner: { runFrame: vi.fn(async () => RESULT) } });
    await expect(plain.runWorkerRgbaFrame('u', null, rgba, 8, 8, 0, 0))
      .rejects.toThrow('RealESRGAN worker RGBA runner binding is unavailable.');
  });

});

describe('pipeline frame drain', () => {
  const WIDTH = 32;
  const HEIGHT = 32;
  const RESULT_W = WIDTH * 4;
  const RESULT_H = HEIGHT * 4;

  function frameResult(width: number = RESULT_W, height: number = RESULT_H): RealEsrganFrameResult {
    return {
      data: new Uint8Array(width * height * 4).fill(9),
      width,
      height,
    };
  }

  function stubOutputWriter(pipeline: any) {
    const outputWriter = {
      writeRgbaResult: vi.fn(),
      presentCroppedResult: vi.fn(),
      writeComposedResult: vi.fn(),
      writeCroppedComposedResult: vi.fn(),
      stretchNearestNeighbor: vi.fn(),
    };
    Object.assign(pipeline, outputWriter);
    return outputWriter;
  }

  it.each(['success', 'validation', 'encode'])('uses CPU priming only after GPU failure (%s)', async status => {
    const pipeline = buildPipeline({ runner: { runFrame: vi.fn(async () => frameResult()) } });
    const output = stubOutputWriter(pipeline);
    const claim = makeClaim(pipeline.readbackByteLength);
    pipeline.device.popErrorScope.mockResolvedValue(status === 'validation' ? { message: 'invalid pass' } : null);
    pipeline.pass({
      beginRenderPass: () => {
        if (status === 'encode') throw new Error('render pass failed');
        return { setPipeline: vi.fn(), setBindGroup: vi.fn(), draw: vi.fn(), end: vi.fn() };
      },
      copyTextureToBuffer: (_source: unknown, target: { buffer: GPUBuffer }) => {
        Object.assign(target.buffer, claim.buffer);
      },
    });
    pipeline.afterSubmit();
    await vi.waitFor(() => expect(output.writeRgbaResult).toHaveBeenCalledOnce());
    expect(output.stretchNearestNeighbor).toHaveBeenCalledTimes(status === 'success' ? 0 : 1);
    expect(pipeline.device.popErrorScope).toHaveBeenCalledOnce();
    pipeline.destroy();
  });

  it('early stale-skip releases the slot without touching the pool or host work', async () => {
    const pipeline = buildPipeline();
    const outputWriter = stubOutputWriter(pipeline);
    pipeline.firstResultLanded = true;
    pipeline.frameJobs.shouldStaleSkip = vi.fn(() => true);
    pipeline.frameJobs.noteStaleSkipped = vi.fn();
    const recordPhaseSample = vi.spyOn(pipeline, 'recordPhaseSample');
    const claim = makeClaim(pipeline.readbackByteLength);

    await pipeline.drainFrame(claim, 1);

    expect(pipeline.frameJobs.noteStaleSkipped).toHaveBeenCalledOnce();
    expect(claim.buffer.mapAsync).not.toHaveBeenCalled();
    expect(outputWriter.writeRgbaResult).not.toHaveBeenCalled();
    expect(recordPhaseSample).not.toHaveBeenCalled();
  });

  it.each(['resolved', 'rejected'])('waits for mapped data after a %s queue check', async status => {
    vi.useFakeTimers();
    const runFrame = vi.fn(async () => frameResult());
    const pipeline = buildPipeline({ runner: { runFrame } });
    const output = stubOutputWriter(pipeline);
    const claim = makeClaim(pipeline.readbackByteLength);
    let finishMap!: () => void;
    vi.mocked(claim.buffer.mapAsync).mockReturnValue(new Promise<undefined>(resolve => { finishMap = () => resolve(undefined); }));
    const check = pipeline.device.queue.onSubmittedWorkDone;
    if (status === 'rejected') check.mockRejectedValueOnce(new Error('Queue check failed'));
    const drain = pipeline.drainFrame(claim, 1);
    await vi.advanceTimersByTimeAsync(10);
    expect(check).toHaveBeenCalledOnce();
    expect(claim.buffer.getMappedRange).not.toHaveBeenCalled();
    expect(runFrame).not.toHaveBeenCalled();
    finishMap();
    await drain;
    expect(output.writeRgbaResult).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cancels the queue check when the mapped data is ready immediately', async () => {
    vi.useFakeTimers();
    const pipeline = buildPipeline({ runner: { runFrame: vi.fn(async () => frameResult()) } });
    const output = stubOutputWriter(pipeline);
    await pipeline.drainFrame(makeClaim(pipeline.readbackByteLength), 1);
    await vi.advanceTimersByTimeAsync(10);
    expect(output.writeRgbaResult).toHaveBeenCalledOnce();
    expect(pipeline.device.queue.onSubmittedWorkDone).not.toHaveBeenCalled();
  });

  it('runs the worker-planar path, presents, and skips phase samples for held stills', async () => {
    const result = frameResult();
    const runFrame = vi.fn(async () => result);
    const pipeline = buildPipeline({ runner: { runFrame } });
    const outputWriter = stubOutputWriter(pipeline);
    const recordPhaseSample = vi.spyOn(pipeline, 'recordPhaseSample');

    await pipeline.drainFrame(makeClaim(pipeline.readbackByteLength), 1);
    expect(runFrame).toHaveBeenCalledOnce();
    expect(outputWriter.writeRgbaResult).toHaveBeenCalledWith(result.data, RESULT_W, RESULT_H);
    expect(pipeline.firstResultLanded).toBe(true);
    expect(recordPhaseSample).toHaveBeenCalledTimes(1);
    expect(recordPhaseSample.mock.calls[0][6]).toBe(false);
    expect(recordPhaseSample.mock.calls[0][5]).toBe(true);

    await pipeline.drainFrame(makeClaim(pipeline.readbackByteLength), 2);
    await pipeline.drainFrame(makeClaim(pipeline.readbackByteLength), 3);
    expect(runFrame).toHaveBeenCalledTimes(3);
    await pipeline.drainFrame(makeClaim(pipeline.readbackByteLength), 4);

    expect(runFrame).toHaveBeenCalledTimes(3);
    expect(outputWriter.writeRgbaResult).toHaveBeenCalledTimes(3);
    expect(recordPhaseSample).toHaveBeenCalledTimes(3);
  });

  it('counts a superseded completion instead of presenting it', async () => {
    const pipeline = buildPipeline({ runner: { runFrame: vi.fn(async () => frameResult()) } });
    const outputWriter = stubOutputWriter(pipeline);
    pipeline.frameJobs.claimPresentation = vi.fn(() => false);
    pipeline.frameJobs.notePresentedDropped = vi.fn();
    const recordPhaseSample = vi.spyOn(pipeline, 'recordPhaseSample');

    await pipeline.drainFrame(makeClaim(pipeline.readbackByteLength), 1);

    expect(pipeline.frameJobs.notePresentedDropped).toHaveBeenCalledOnce();
    expect(outputWriter.writeRgbaResult).not.toHaveBeenCalled();
    expect(pipeline.firstResultLanded).toBe(false);
    expect(recordPhaseSample).toHaveBeenCalledTimes(1);
  });

  it('routes an infer failure to the error hook and reports the dead runner', async () => {
    const failure = new Error('boom');
    const runner: RealEsrganInferenceRunner = { runFrame: vi.fn(async () => { throw failure; }) };
    const onRunnerDead = vi.fn(async () => undefined);
    const pipeline = buildPipeline({ runner, onRunnerDead });
    stubOutputWriter(pipeline);
    const handleInferenceError = vi.spyOn(pipeline, 'handleInferenceError');
    const recordPhaseSample = vi.spyOn(pipeline, 'recordPhaseSample');

    await pipeline.drainFrame(makeClaim(pipeline.readbackByteLength), 1);

    expect(handleInferenceError).toHaveBeenCalledWith(failure, 'infer');
    expect(recordPhaseSample).toHaveBeenCalledTimes(1);
    expect(onRunnerDead).toHaveBeenCalledWith(runner);
    expect(pipeline.runner).toBeNull();
  });

  it('holds an identical native result but refreshes a change outside the stillframe samples', async () => {
    const runFrameRgba = vi.fn(async () => frameResult(256, 128));
    const pipeline = buildPipeline({
      width: 64, height: 32, runner: { runFrame: vi.fn(), runFrameRgba },
    });
    const writer = stubOutputWriter(pipeline);
    pipeline.firstResultLanded = true;
    const claim = makeClaim(64 * 32 * 4);
    await pipeline.drainFrame(claim, 1);
    await pipeline.drainFrame(claim, 2);
    expect(writer.writeRgbaResult).toHaveBeenCalledOnce();
    const input = new Uint8Array(claim.buffer.getMappedRange());
    input[6] = 255;
    await pipeline.drainFrame(claim, 3);
    await pipeline.drainFrame(claim, 4);
    expect(runFrameRgba).toHaveBeenCalledTimes(2);
    expect(writer.writeRgbaResult).toHaveBeenCalledTimes(2);
  });

  it('feeds the native rgba runner the tight readback bytes without repacking', async () => {
    const result = frameResult(64 * 4, 32 * 4);
    const seen: Uint8Array[] = [];
    const runFrameRgba = vi.fn(async (_modelUrl: string, _width: number, _height: number, rgba: Uint8Array) => {
      seen.push(rgba);
      return result;
    });
    const runner = {
      runFrame: vi.fn(async () => result),
      runFrameRgba,
    } as unknown as RealEsrganInferenceRunner;
    const pipeline = buildPipeline({ width: 64, height: 32, runner });
    const outputWriter = stubOutputWriter(pipeline);
    pipeline.firstResultLanded = true;
    const readbackByteLength = planReadback(64, 32, 'rgba8unorm').byteLength;

    await pipeline.drainFrame(makeClaim(readbackByteLength), 1);

    expect(runFrameRgba).toHaveBeenCalledOnce();
    const expected = new Uint8Array(readbackByteLength);
    for (let i = 0; i < expected.length; i += 1) expected[i] = (i * 7) % 251;
    expect(seen[0]).toEqual(expected);
    expect(outputWriter.writeRgbaResult).toHaveBeenCalledWith(result.data, 64 * 4, 32 * 4);
  });
});
