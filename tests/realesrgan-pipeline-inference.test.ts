import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRealEsrganPipelineClass } from '../src/core/realesrgan-pipeline';
import { RealEsrganNativeVulkanClient } from '../src/core/realesrgan-native-vulkan-client';
import { RealEsrganPipelineSession } from '../src/core/realesrgan-pipeline-session';
import { RealEsrganReadbackStrategy } from '../src/core/realesrgan-readback-strategy';
import { RealEsrganTextureStrategy } from '../src/core/realesrgan-texture-strategy';
import { RealEsrganTextureFrame } from '../src/core/realesrgan-texture-frame';
import { planReadback } from '../src/shared/realesrgan-readback';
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

interface BuildOptions {
  width?: number;
  height?: number;
  runner?: RealEsrganInferenceRunner | null;
  onRunnerDead?: (runner: RealEsrganInferenceRunner) => unknown;
  targetDimensions?: { width: number; height: number };
}

function buildPipeline(options: BuildOptions = {}): any {
  const width = options.width ?? 32;
  const height = options.height ?? 32;
  const runner = options.runner ?? null;
  const binding = runner
    ? {
      runner,
      onRunnerDead: options.onRunnerDead,
    }
    : null;
  const Ctor = createRealEsrganPipelineClass(binding);
  return new Ctor({
    device: makeFakeDevice() as unknown as GPUDevice,
    inputTexture: makeTexture(width, height),
    ...(options.targetDimensions ? { targetDimensions: options.targetDimensions } : {}),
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

function makeTextureStrategy(runner: Partial<RealEsrganInferenceRunner>, texture: object) {
  const session = new RealEsrganPipelineSession({ runner: runner as RealEsrganInferenceRunner });
  session.firstResultLanded = true;
  const strategy = new RealEsrganTextureStrategy({
    session,
    queue: makeFakeDevice().queue as unknown as GPUQueue,
    texture: texture as RealEsrganTextureFrame,
    outputTexture: makeTexture(128, 128),
    inferenceWidth: 32,
    inferenceHeight: 32,
  });
  return { session, strategy };
}

describe('pipeline inference paths', () => {
  it('reports a changed output size for a new target only with the native runner', () => {
    const targetDimensions = { width: 64, height: 64 };
    const native = buildPipeline({ runner: { kind: 'native', runFrame: vi.fn() }, targetDimensions });
    expect(native.getOutputDimensions()).toEqual(targetDimensions);
    expect(native.matchesTarget(targetDimensions)).toBe(true);
    expect(native.matchesTarget({ width: 128, height: 128 })).toBe(false);

    const wgpu = buildPipeline({ runner: { kind: 'wgpu', runFrame: vi.fn() }, targetDimensions });
    expect(wgpu.matchesTarget({ width: 128, height: 128 })).toBe(true);
    native.destroy();
    wgpu.destroy();
  });

  it('releases the scan slot after submission but waits for presentation before planning the next update', async () => {
    const crop = { x: 0, y: 0, width: 32, height: 32 };
    let complete!: () => void;
    const gpu = new Promise<void>(resolve => { complete = resolve; });
    const texture = {
      pixels: {},
      plan: vi.fn().mockReturnValueOnce({ crop, changed: crop }).mockReturnValue(null),
      markPresented: vi.fn(),
    };
    const runTexture = vi.fn((_pixels, _output, _crop, _changed, submitted) => {
      submitted();
      return gpu;
    });
    const { strategy } = makeTextureStrategy({ runTexture }, texture);
    await strategy.process(makeClaim(RealEsrganTextureFrame.readbackBytes), 2);
    expect(texture.markPresented).not.toHaveBeenCalled();
    const next = makeClaim(RealEsrganTextureFrame.readbackBytes);
    const pending = strategy.process(next, 3);
    await vi.waitFor(() => expect(next.buffer.unmap).toHaveBeenCalledOnce());
    expect(texture.plan).toHaveBeenCalledOnce();
    complete();
    await pending;
    expect(texture.markPresented).toHaveBeenCalledWith(crop);
    expect(texture.plan).toHaveBeenCalledTimes(2);
    expect(runTexture).toHaveBeenCalledOnce();
  });

  it('does not dispatch a pending scan to a runner that failed after submission', async () => {
    const crop = { x: 0, y: 0, width: 32, height: 32 };
    const texture = { pixels: {}, plan: vi.fn(() => ({ crop, changed: crop })), markPresented: vi.fn() };
    let fail!: (error: Error) => void;
    const gpu = new Promise<void>((_, reject) => { fail = reject; });
    const runTexture = vi.fn((_pixels, _output, _crop, _changed, submitted) => {
      submitted();
      return gpu;
    });
    const { session, strategy } = makeTextureStrategy({ runTexture }, texture);
    const handleInferenceError = vi.spyOn(session, 'handleInferenceError');
    await strategy.process(makeClaim(RealEsrganTextureFrame.readbackBytes), 2);
    const pending = strategy.process(makeClaim(RealEsrganTextureFrame.readbackBytes), 3);
    fail(new Error('GPU submission failed'));
    await pending;
    expect(runTexture).toHaveBeenCalledOnce();
    expect(texture.markPresented).toHaveBeenCalledWith(null);
    expect(handleInferenceError).toHaveBeenCalledOnce();
    expect(session.runner).toBeNull();
  });

  it.each([
    [1920, 1080, 1080, 1280, 720, 720],
    [3840, 2160, 2160, 1280, 720, 720],
    [1920, 1080, 480, 853, 480, 720],
    [2560, 1080, 1080, 1138, 480, 480],
    [4096, 512, 720, 2048, 256, 360],
    [1024, 1024, 1080, 1024, 1024, null],
  ])('fits %ix%i at cap %i before allocating the output and scan slot', (width, height, cap, w, h, limit) => {
    const device = makeFakeDevice();
    const Pipeline = createRealEsrganPipelineClass({ runner: {
      kind: 'wgpu', maxTexturePixels: 1_048_576, maxFrameDim: 2048, runFrame: vi.fn(), runTexture: vi.fn(),
    } });
    const pipeline = new Pipeline({
      device: device as unknown as GPUDevice, inputTexture: makeTexture(width, height),
      params: { maxInferenceHeight: cap },
    });
    expect(pipeline.getOutputDimensions?.()).toEqual({ width: w * 4, height: h * 4 });
    expect(pipeline.realesrganCapLimit).toBe(limit);
    const staging = device.createBuffer.mock.calls.filter(([desc]) => desc.usage & GPUBufferUsage.MAP_READ);
    expect(staging).toEqual([[expect.objectContaining({ size: RealEsrganTextureFrame.readbackBytes })]]);
    pipeline.destroy?.();
  });

  it('leaves native inference above the WebGPU pixel limit at the requested size', () => {
    const runner = { kind: 'native' as const, maxFrameDim: 4096, runFrame: vi.fn() };
    const pipeline = buildPipeline({ width: 1920, height: 1080, runner });
    expect(pipeline.getOutputDimensions()).toEqual({ width: 7680, height: 4320 });
    expect(pipeline.realesrganCapLimit).toBeNull();
    pipeline.destroy();
  });

  it('uses the texture path only at or below the runner texture pixel limit', () => {
    const runner = {
      runFrame: vi.fn(async () => RESULT),
      runTexture: vi.fn(async () => undefined),
      maxTexturePixels: 2048,
    };
    const small = buildPipeline({ width: 32, height: 32, runner });
    expect(small.strategy).toBeInstanceOf(RealEsrganTextureStrategy);
    const large = buildPipeline({ width: 64, height: 64, runner });
    expect(large.strategy).toBeInstanceOf(RealEsrganReadbackStrategy);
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
      stretchNearestNeighbor: vi.fn(),
    };
    Object.assign(pipeline.strategy.options.output, outputWriter);
    return outputWriter;
  }

  it.each(['success', 'validation', 'encode'])('uses CPU priming only after GPU failure (%s)', async status => {
    const pipeline = buildPipeline({ runner: { runFrame: vi.fn(async () => frameResult()) } });
    const output = stubOutputWriter(pipeline);
    const claim = makeClaim(pipeline.setup.readbackByteLength);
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
    pipeline.session.firstResultLanded = true;
    pipeline.session.frameJobs.shouldStaleSkip = vi.fn(() => true);
    pipeline.session.frameJobs.noteStaleSkipped = vi.fn();
    const recordPhaseSample = vi.spyOn(pipeline.session.phases, 'record');
    const claim = makeClaim(pipeline.setup.readbackByteLength);

    await pipeline.strategy.process(claim, 1, null);

    expect(pipeline.session.frameJobs.noteStaleSkipped).toHaveBeenCalledOnce();
    expect(claim.buffer.mapAsync).not.toHaveBeenCalled();
    expect(outputWriter.writeRgbaResult).not.toHaveBeenCalled();
    expect(recordPhaseSample).not.toHaveBeenCalled();
  });

  it.each(['resolved', 'rejected'])('waits for mapped data after a %s queue check', async status => {
    vi.useFakeTimers();
    const runFrame = vi.fn(async () => frameResult());
    const pipeline = buildPipeline({ runner: { runFrame } });
    const output = stubOutputWriter(pipeline);
    const claim = makeClaim(pipeline.setup.readbackByteLength);
    let finishMap!: () => void;
    vi.mocked(claim.buffer.mapAsync).mockReturnValue(new Promise<undefined>(resolve => { finishMap = () => resolve(undefined); }));
    const check = pipeline.device.queue.onSubmittedWorkDone;
    if (status === 'rejected') check.mockRejectedValueOnce(new Error('Queue check failed'));
    const drain = pipeline.strategy.process(claim, 1, null);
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
    await pipeline.strategy.process(makeClaim(pipeline.setup.readbackByteLength), 1, null);
    await vi.advanceTimersByTimeAsync(10);
    expect(output.writeRgbaResult).toHaveBeenCalledOnce();
    expect(pipeline.device.queue.onSubmittedWorkDone).not.toHaveBeenCalled();
  });

  it('runs the planar path, presents, and skips phase samples for held stills', async () => {
    const result = frameResult();
    const runFrame = vi.fn(async () => result);
    const pipeline = buildPipeline({ runner: { runFrame } });
    const outputWriter = stubOutputWriter(pipeline);
    const recordPhaseSample = vi.spyOn(pipeline.session.phases, 'record');

    await pipeline.strategy.process(makeClaim(pipeline.setup.readbackByteLength), 1, null);
    expect(runFrame).toHaveBeenCalledOnce();
    expect(outputWriter.writeRgbaResult).toHaveBeenCalledWith(result.data, RESULT_W, RESULT_H);
    expect(pipeline.session.firstResultLanded).toBe(true);
    expect(recordPhaseSample).toHaveBeenCalledTimes(1);
    expect(recordPhaseSample).toHaveBeenCalledWith(
      expect.objectContaining({ usedRunner: true, servedNative: false, composedOnGpu: false }),
    );

    await pipeline.strategy.process(makeClaim(pipeline.setup.readbackByteLength), 2, null);
    await pipeline.strategy.process(makeClaim(pipeline.setup.readbackByteLength), 3, null);
    expect(runFrame).toHaveBeenCalledTimes(3);
    await pipeline.strategy.process(makeClaim(pipeline.setup.readbackByteLength), 4, null);

    expect(runFrame).toHaveBeenCalledTimes(3);
    expect(outputWriter.writeRgbaResult).toHaveBeenCalledTimes(3);
    expect(recordPhaseSample).toHaveBeenCalledTimes(3);
  });

  it('counts a superseded completion instead of presenting it', async () => {
    const pipeline = buildPipeline({ runner: { runFrame: vi.fn(async () => frameResult()) } });
    const outputWriter = stubOutputWriter(pipeline);
    pipeline.session.frameJobs.claimPresentation = vi.fn(() => false);
    pipeline.session.frameJobs.notePresentedDropped = vi.fn();
    const recordPhaseSample = vi.spyOn(pipeline.session.phases, 'record');

    await pipeline.strategy.process(makeClaim(pipeline.setup.readbackByteLength), 1, null);

    expect(pipeline.session.frameJobs.notePresentedDropped).toHaveBeenCalledOnce();
    expect(outputWriter.writeRgbaResult).not.toHaveBeenCalled();
    expect(pipeline.session.firstResultLanded).toBe(false);
    expect(recordPhaseSample).toHaveBeenCalledTimes(1);
  });

  it('routes an infer failure to the error hook and reports the dead runner', async () => {
    const failure = new Error('boom');
    const runner: RealEsrganInferenceRunner = { runFrame: vi.fn(async () => { throw failure; }) };
    const onRunnerDead = vi.fn(async () => undefined);
    const pipeline = buildPipeline({ runner, onRunnerDead });
    stubOutputWriter(pipeline);
    const handleInferenceError = vi.spyOn(pipeline.session, 'handleInferenceError');
    const recordPhaseSample = vi.spyOn(pipeline.session.phases, 'record');

    await pipeline.strategy.process(makeClaim(pipeline.setup.readbackByteLength), 1, null);

    expect(handleInferenceError).toHaveBeenCalledWith(failure, 'infer');
    expect(recordPhaseSample).toHaveBeenCalledTimes(1);
    expect(onRunnerDead).toHaveBeenCalledWith(runner);
    expect(pipeline.session.runner).toBeNull();
  });

  it('keeps video moving without readbacks after a runner fails', async () => {
    const runner = { runFrame: vi.fn(async () => { throw new Error('inference failed'); }) };
    const pipeline = buildPipeline({ runner });
    await pipeline.strategy.process(makeClaim(pipeline.setup.readbackByteLength), 1, null);
    const encoder = {
      beginRenderPass: vi.fn(() => ({ setPipeline: vi.fn(), setBindGroup: vi.fn(), draw: vi.fn(), end: vi.fn() })),
      copyTextureToBuffer: vi.fn(),
    };
    pipeline.pass(encoder);
    pipeline.afterSubmit();
    expect(encoder.beginRenderPass).toHaveBeenCalledOnce();
    expect(encoder.copyTextureToBuffer).not.toHaveBeenCalled();
    pipeline.destroy();
  });

  it('uploads packed native changes only against the displayed base, including after a cache hit', async () => {
    let request = 0;
    const client = await RealEsrganNativeVulkanClient.create({
      resolveEndpoint: async () => ({ ok: true, port: 1, token: 'test' }),
      fetchImpl: async (_, init) => {
        const base = new Headers(init?.headers).get('X-Frame-Base');
        const headers = new Headers({ 'X-Frame-Id': String(++request) });
        if (base) headers.set('X-Frame-Patch', `${base},3,4,5,2`);
        return new Response(new Uint8Array(base ? 40 : 128 * 128 * 4).fill(request), { headers });
      },
    });
    const pipeline = buildPipeline({ runner: client });
    const write = pipeline.device.queue.writeTexture;
    const claim = makeClaim(pipeline.setup.readbackByteLength);
    const send = async (frame: number, value: number) => {
      new Uint8Array(claim.buffer.getMappedRange())[0] = value;
      await pipeline.strategy.process(claim, frame, null);
    };
    await send(1, 1);
    await send(2, 2);
    expect(write).toHaveBeenLastCalledWith(
      expect.objectContaining({ origin: { x: 3, y: 4 } }), new Uint8Array(40).fill(2),
      { bytesPerRow: 20, rowsPerImage: 2 }, [5, 2, 1],
    );
    await send(3, 3);
    await send(4, 2);
    expect(request).toBe(3);
    expect(write.mock.calls[3][3]).toEqual([128, 128, 1]);
    expect(write.mock.calls[3][1][(4 * 128 + 3) * 4]).toBe(2);
    await send(5, 4);
    expect(request).toBe(4);
    expect(write.mock.calls[4][3]).toEqual([128, 128, 1]);
    expect(write.mock.calls[4][1][(4 * 128 + 3) * 4]).toBe(4);
    await send(6, 5);
    expect(write.mock.calls[5][3]).toEqual([5, 2, 1]);
    pipeline.destroy();
  });

  it('drops a late native patch and fully uploads the next result based on that hidden frame', async () => {
    let finish!: (response: Response) => void;
    const patch = (base: number, id: number, x: number) => new Response(new Uint8Array(4).fill(id), {
      headers: { 'X-Frame-Id': String(id), 'X-Frame-Patch': `${base},${x},0,1,1` },
    });
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(new Response(new Uint8Array(128 * 128 * 4), { headers: { 'X-Frame-Id': '1' } }))
      .mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }))
      .mockResolvedValueOnce(patch(1, 3, 3))
      .mockResolvedValueOnce(patch(2, 4, 4));
    const runner = await RealEsrganNativeVulkanClient.create({
      resolveEndpoint: async () => ({ ok: true, port: 1, token: 'test' }), fetchImpl,
    });
    const pipeline = buildPipeline({ runner });
    const write = pipeline.device.queue.writeTexture;
    const send = (frame: number) => {
      const claim = makeClaim(pipeline.setup.readbackByteLength);
      new Uint8Array(claim.buffer.getMappedRange())[0] = frame;
      return pipeline.strategy.process(claim, frame, null);
    };
    await send(1);
    const late = send(2);
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));
    await send(3);
    finish(patch(1, 2, 2));
    await late;
    expect(write).toHaveBeenCalledTimes(2);
    expect(write.mock.calls[1][0].origin).toEqual({ x: 3, y: 0 });
    await send(4);
    expect(write.mock.calls[2][3]).toEqual([128, 128, 1]);
    expect(write.mock.calls[2][1].slice(8, 20)).toEqual(new Uint8Array([2, 2, 2, 2, 0, 0, 0, 0, 4, 4, 4, 4]));
    pipeline.destroy();
  });

  it('offsets a native patch inside the crop and replaces the full image when bars disappear', async () => {
    const full = frameResult(256, 384);
    const cropped = frameResult(256, 256);
    const update = {
      ...frameResult(256, 256),
      patch: { base: new WeakRef(cropped), x: 5, y: 3, width: 2, height: 1, data: new Uint8Array(8).fill(10) },
    };
    const runner = {
      kind: 'native' as const,
      runFrame: vi.fn(async () => full),
      runFrameRgba: vi.fn().mockResolvedValueOnce(full).mockResolvedValueOnce(cropped)
        .mockResolvedValueOnce(update).mockResolvedValueOnce(full),
    };
    const pipeline = buildPipeline({ width: 64, height: 96, runner });
    const claim = makeClaim(64 * 96 * 4);
    const input = new Uint8Array(claim.buffer.getMappedRange());
    input.fill(0).fill(42, 16 * 256, 80 * 256);
    for (let frame = 1; frame <= 31; frame++) await pipeline.strategy.process(claim, frame, null);
    const write = pipeline.device.queue.writeTexture;
    write.mockClear();
    input[16 * 256]++;
    await pipeline.strategy.process(claim, 32, null);
    expect(write).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ origin: { x: 5, y: 67 } }), new Uint8Array(8).fill(10),
      { bytesPerRow: 8, rowsPerImage: 1 }, [2, 1, 1],
    );
    input.fill(42);
    await pipeline.strategy.process(claim, 33, null);
    expect(write.mock.calls[1][0].origin).toEqual({ x: 0, y: 0 });
    expect(write.mock.calls[1][3]).toEqual([256, 384, 1]);
    pipeline.destroy();
  });

  it('holds an identical native result but refreshes a change outside the stillframe samples', async () => {
    const runFrameRgba = vi.fn(async () => frameResult(256, 128));
    const pipeline = buildPipeline({
      width: 64, height: 32, runner: { runFrame: vi.fn(), runFrameRgba },
    });
    const writer = stubOutputWriter(pipeline);
    pipeline.session.firstResultLanded = true;
    const claim = makeClaim(64 * 32 * 4);
    await pipeline.strategy.process(claim, 1, null);
    await pipeline.strategy.process(claim, 2, null);
    expect(writer.writeRgbaResult).toHaveBeenCalledOnce();
    const input = new Uint8Array(claim.buffer.getMappedRange());
    input[6] = 255;
    await pipeline.strategy.process(claim, 3, null);
    await pipeline.strategy.process(claim, 4, null);
    expect(runFrameRgba).toHaveBeenCalledTimes(2);
    expect(writer.writeRgbaResult).toHaveBeenCalledTimes(2);
  });

  it('passes the frame size and transport target to the planar runner', async () => {
    const runFrame = vi.fn(async () => frameResult());
    const pipeline = buildPipeline({ runner: { runFrame } });
    stubOutputWriter(pipeline);
    await pipeline.strategy.process(makeClaim(pipeline.setup.readbackByteLength), 1, null);
    expect(runFrame).toHaveBeenCalledWith(WIDTH, HEIGHT, expect.any(Float32Array), 0, 0);
  });

  it('avoids mapping queued readbacks without a runner', async () => {
    const pipeline = buildPipeline();
    const output = stubOutputWriter(pipeline);
    const handleInferenceError = vi.spyOn(pipeline.session, 'handleInferenceError');
    const claim = makeClaim(pipeline.setup.readbackByteLength);
    await pipeline.strategy.process(claim, 1, null);
    expect(claim.buffer.mapAsync).not.toHaveBeenCalled();
    expect(output.writeRgbaResult).not.toHaveBeenCalled();
    expect(handleInferenceError).not.toHaveBeenCalled();
    expect(pipeline.getPhaseStats()).toBeNull();
  });

  it.each(['success', 'inference failure', 'map failure'])('returns every frame buffer to the pool after %s', async outcome => {
    const runFrame = vi.fn(async () => {
      if (outcome === 'inference failure') throw new Error('boom');
      return frameResult();
    });
    const pipeline = buildPipeline({ runner: { runFrame } });
    stubOutputWriter(pipeline);
    const { pool } = pipeline.strategy.options;
    const acquire = vi.spyOn(pool, 'acquire');
    const release = vi.spyOn(pool, 'release');
    const claim = makeClaim(pipeline.setup.readbackByteLength);
    if (outcome === 'map failure') vi.mocked(claim.buffer.mapAsync).mockRejectedValueOnce(new Error('map failed'));
    await pipeline.strategy.process(claim, 1, null);
    expect(acquire).toHaveBeenCalled();
    expect(release.mock.calls.map(([buffer]) => buffer)).toEqual(acquire.mock.results.map(({ value }) => value));
    expect(claim.buffer.unmap).toHaveBeenCalled();
  });

  it('feeds the native rgba runner the tight readback bytes without repacking', async () => {
    const result = frameResult(64 * 4, 32 * 4);
    const seen: Uint8Array[] = [];
    const runFrameRgba = vi.fn(async (_width: number, _height: number, rgba: Uint8Array) => {
      seen.push(rgba);
      return result;
    });
    const runner = {
      runFrame: vi.fn(async () => result),
      runFrameRgba,
    } as unknown as RealEsrganInferenceRunner;
    const pipeline = buildPipeline({ width: 64, height: 32, runner });
    const outputWriter = stubOutputWriter(pipeline);
    pipeline.session.firstResultLanded = true;
    const readbackByteLength = planReadback(64, 32, 'rgba8unorm').byteLength;

    await pipeline.strategy.process(makeClaim(readbackByteLength), 1, null);

    expect(runFrameRgba).toHaveBeenCalledOnce();
    const expected = new Uint8Array(readbackByteLength);
    for (let i = 0; i < expected.length; i += 1) expected[i] = (i * 7) % 251;
    expect(seen[0]).toEqual(expected);
    expect(outputWriter.writeRgbaResult).toHaveBeenCalledWith(result.data, 64 * 4, 32 * 4);
  });
});
