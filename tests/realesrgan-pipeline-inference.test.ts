import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InferenceSession } from 'onnxruntime-web';
import { createRealEsrganPipelineClass } from '../src/core/realesrgan-pipeline';
import { RealEsrganSessionFactory } from '../src/core/realesrgan-session';
import { planReadback } from '../src/shared/realesrgan-readback';
import type { RealEsrganModelAssets } from '../src/core/realesrgan-model-assets';
import type { RealEsrganFrameResult, RealEsrganInferenceRunner } from '../src/core/realesrgan-runner';
import type { RealEsrganStagingClaim } from '../src/core/realesrgan-staging-slots';

const runtime = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock('onnxruntime-web', () => ({
  env: { wasm: {} },
  InferenceSession: { create: runtime.create },
  Tensor: class {
    constructor(
      public readonly type: string,
      public readonly data: unknown,
      public readonly dims: number[],
    ) {}
  },
}));

const RESULT: RealEsrganFrameResult = {
  data: new Uint8Array(4),
  width: 2,
  height: 2,
};

function fakeSession(): InferenceSession {
  return {
    inputNames: ['input'],
    outputNames: ['output'],
    run: vi.fn(async () => ({ output: { data: new Float32Array([1, 2, 3, 4]) } })),
  } as unknown as InferenceSession;
}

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
    createComputePipeline: vi.fn(() => { throw new Error('no compute support'); }),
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
    urlForShape: () => 'models/static.onnx',
    fp16UrlForShape: () => 'models/dynamic-fp16.onnx',
  };
}

interface BuildOptions {
  width?: number;
  height?: number;
  runner?: RealEsrganInferenceRunner | null;
  modelAssets?: RealEsrganModelAssets | null;
  getSession?: ((width: number, height: number) => Promise<InferenceSession>) | null;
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
  const Ctor = createRealEsrganPipelineClass(binding, options.getSession ?? null, null);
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
  runtime.create.mockReset();
});

describe('pipeline inference paths', () => {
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

  it('delegates the requested shape and keys the full-shape warmup handle', async () => {
    const session = fakeSession();
    const getSession = vi.fn(async () => session);
    const pipeline = buildPipeline({
      width: 64,
      height: 64,
      runner: { runFrame: vi.fn(async () => RESULT) },
      getSession,
    });

    await expect(pipeline.ensureFallbackSessionFor(8, 8)).resolves.toBe(session);
    expect(getSession).toHaveBeenCalledWith(8, 8);

    await expect(pipeline.ensureFallbackSession()).resolves.toBe(session);
    expect(getSession).toHaveBeenLastCalledWith(64, 64);
  });

  it('passes a rejected build through so the next call retries', async () => {
    const session = fakeSession();
    const getSession = vi.fn()
      .mockRejectedValueOnce(new Error('build failed'))
      .mockResolvedValueOnce(session);
    const pipeline = buildPipeline({
      runner: { runFrame: vi.fn(async () => RESULT) },
      getSession,
    });
    await expect(pipeline.ensureFallbackSessionFor(8, 8)).rejects.toThrow('build failed');
    await expect(pipeline.ensureFallbackSessionFor(8, 8)).resolves.toBe(session);
    expect(getSession).toHaveBeenCalledTimes(2);
  });

  it('rejects when no session factory is wired', async () => {
    const pipeline = buildPipeline({ runner: { runFrame: vi.fn(async () => RESULT) } });
    await expect(pipeline.ensureFallbackSessionFor(8, 8))
      .rejects.toThrow('RealESRGAN main-thread fallback session is unavailable.');
  });

  it('clears both deadlines after a successful frame', async () => {
    const pipeline = buildPipeline({
      runner: { runFrame: vi.fn(async () => RESULT) },
      getSession: async () => fakeSession(),
    });
    vi.useFakeTimers();
    await expect(pipeline.runSessionInference(new Float32Array(3 * 4 * 4), 4, 4))
      .resolves.toEqual(new Float32Array([1, 2, 3, 4]));
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears the build deadline when session creation rejects', async () => {
    const pipeline = buildPipeline({
      runner: { runFrame: vi.fn(async () => RESULT) },
      getSession: async () => { throw new Error('session creation failed'); },
    });
    vi.useFakeTimers();
    await expect(pipeline.runSessionInference(new Float32Array(3), 1, 1))
      .rejects.toThrow('session creation failed');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears both deadlines when inference rejects', async () => {
    const session = fakeSession();
    vi.mocked(session.run).mockRejectedValueOnce(new Error('inference failed'));
    const pipeline = buildPipeline({
      runner: { runFrame: vi.fn(async () => RESULT) },
      getSession: async () => session,
    });
    vi.useFakeTimers();
    await expect(pipeline.runSessionInference(new Float32Array(3), 1, 1))
      .rejects.toThrow('inference failed');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('still bounds a hung session build and retries on the next frame', async () => {
    const getSession = vi.fn<() => Promise<InferenceSession>>()
      .mockImplementationOnce(() => new Promise(() => undefined))
      .mockResolvedValue(fakeSession());
    const pipeline = buildPipeline({
      runner: { runFrame: vi.fn(async () => RESULT) },
      getSession,
    });
    vi.useFakeTimers();
    const first = pipeline.runSessionInference(new Float32Array(3), 1, 1).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await first).toMatchObject({
      message: 'RealESRGAN fallback session build timed out after 30000ms',
      code: 'infer-retry',
    });
    await expect(pipeline.runSessionInference(new Float32Array(3), 1, 1))
      .resolves.toEqual(new Float32Array([1, 2, 3, 4]));
    expect(vi.getTimerCount()).toBe(0);
  });

  it('still bounds a hung inference with a transient timeout', async () => {
    const session = fakeSession();
    vi.mocked(session.run).mockImplementationOnce(() => new Promise(() => undefined));
    const pipeline = buildPipeline({
      runner: { runFrame: vi.fn(async () => RESULT) },
      getSession: async () => session,
    });
    vi.useFakeTimers();
    const failed = pipeline.runSessionInference(new Float32Array(3), 1, 1).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await failed).toMatchObject({
      message: 'RealESRGAN session run timed out after 30000ms',
      code: 'infer-retry',
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('builds a float32 tensor, runs the session and returns the output data', async () => {
    const session = fakeSession();
    const getSession = vi.fn(async () => session);
    const pipeline = buildPipeline({
      runner: { runFrame: vi.fn(async () => RESULT) },
      getSession,
    });
    const tile = new Float32Array(3 * 4 * 4);

    const out = await pipeline.runSessionInference(tile, 4, 4);

    expect(getSession).toHaveBeenCalledWith(4, 4);
    expect(out).toEqual(new Float32Array([1, 2, 3, 4]));
    const run = session.run as unknown as ReturnType<typeof vi.fn>;
    expect(run).toHaveBeenCalledOnce();
    expect(Object.keys(run.mock.calls[0][0] as object)).toEqual(['input']);
  });

  it('throws when the session returns no output tensor', async () => {
    const session = {
      inputNames: ['input'],
      outputNames: ['output'],
      run: vi.fn(async () => ({})),
    } as unknown as InferenceSession;
    const pipeline = buildPipeline({
      runner: { runFrame: vi.fn(async () => RESULT) },
      getSession: async () => session,
    });

    await expect(pipeline.runSessionInference(new Float32Array(3 * 4 * 4), 4, 4))
      .rejects.toThrow('RealESRGAN inference returned no output tensor.');
  });

  it('retries a hung fallback build through the real session factory', async () => {
    vi.useFakeTimers();
    runtime.create.mockImplementationOnce(() => new Promise(() => {}));
    const factory = new RealEsrganSessionFactory({
      resolveModelUrl: name => name,
      threading: { numThreads: 1 },
      execution: { preferInt8: false },
    });
    const pipeline = buildPipeline({
      runner: { runFrame: vi.fn(async () => RESULT) },
      getSession: (width, height) => factory.createSession('RealEsrganX4', width, height),
    });
    const first = pipeline.runSessionInference(new Float32Array(3), 1, 1).catch((error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await first).toBe('RealESRGAN fallback session build timed out after 30000ms');
    runtime.create.mockResolvedValue({
      inputNames: ['input'], outputNames: ['output'],
      run: async () => ({ output: { data: new Float32Array([1, 2, 3, 4]) } }),
    });
    const second = pipeline.runSessionInference(new Float32Array(3), 1, 1)
      .then((data: Float32Array) => ({ ok: true, pixels: Array.from(data) }), (error: Error) => ({ ok: false, error: error.message }));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await second).toEqual({ ok: true, pixels: [1, 2, 3, 4] });
  });

  it('bounds fallback warmup even when an injected session provider never settles', async () => {
    const pipeline = buildPipeline({
      runner: { runFrame: vi.fn(async () => RESULT) },
      getSession: () => new Promise(() => {}),
    });
    vi.useFakeTimers();
    const failed = pipeline.ensureFallbackSession().catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await failed).toMatchObject({ code: 'infer-retry' });
    expect(vi.getTimerCount()).toBe(0);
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

    expect(runFrame).toHaveBeenCalledTimes(2);
    expect(outputWriter.writeRgbaResult).toHaveBeenCalledTimes(2);
    expect(recordPhaseSample).toHaveBeenCalledTimes(2);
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
