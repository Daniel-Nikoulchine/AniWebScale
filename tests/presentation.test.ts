import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Renderer } from '../src/core/renderer';

function gpuTexture(width: number, height: number, label = ''): GPUTexture {
  return {
    width,
    height,
    label,
    createView: vi.fn(() => ({} as GPUTextureView)),
    destroy: vi.fn(),
  } as unknown as GPUTexture;
}

interface Recorder {
  bindGroups: GPUBindGroupDescriptor[];
  renderPasses: { colorAttachments: GPURenderPassColorAttachment[]; draws: number[] }[];
  copies: { destination: GPUTexelCopyTextureInfo }[];
  written: unknown[][];
  submitted: number;
  textures: GPUTexture[];
}

function fakeDevice(): { device: GPUDevice; recorder: Recorder } {
  const recorder: Recorder = {
    bindGroups: [],
    renderPasses: [],
    copies: [],
    written: [],
    submitted: 0,
    textures: [],
  };
  const device = {
    createBindGroupLayout: vi.fn(() => ({} as GPUBindGroupLayout)),
    createPipelineLayout: vi.fn(() => ({} as GPUPipelineLayout)),
    createShaderModule: vi.fn(() => ({} as GPUShaderModule)),
    createRenderPipelineAsync: vi.fn(async () => ({} as GPURenderPipeline)),
    createSampler: vi.fn(() => ({} as GPUSampler)),
    createBuffer: vi.fn(() => ({ destroy: vi.fn() } as unknown as GPUBuffer)),
    createBindGroup: vi.fn((descriptor: GPUBindGroupDescriptor) => {
      recorder.bindGroups.push(descriptor);
      return {} as GPUBindGroup;
    }),
    createTexture: vi.fn((descriptor: GPUTextureDescriptor) => {
      const size = descriptor.size as number[];
      const texture = gpuTexture(size[0], size[1], descriptor.label ?? '');
      recorder.textures.push(texture);
      return texture;
    }),
    createCommandEncoder: vi.fn(() => encoder(recorder)),
    queue: {
      writeBuffer: vi.fn((...args: unknown[]) => recorder.written.push(args)),
      submit: vi.fn(() => { recorder.submitted += 1; }),
    },
  };
  return { device: device as unknown as GPUDevice, recorder };
}

function encoder(recorder: Recorder): GPUCommandEncoder {
  return {
    beginRenderPass: (descriptor: GPURenderPassDescriptor) => {
      const pass = {
        colorAttachments: descriptor.colorAttachments as GPURenderPassColorAttachment[],
        draws: [] as number[],
      };
      recorder.renderPasses.push(pass);
      return {
        setPipeline: vi.fn(),
        setBindGroup: vi.fn(),
        draw: (count: number) => pass.draws.push(count),
        end: vi.fn(),
      };
    },
    copyTextureToTexture: (
      _source: GPUTexelCopyTextureInfo,
      destination: GPUTexelCopyTextureInfo,
    ) => { recorder.copies.push({ destination }); },
    finish: vi.fn(() => ({} as GPUCommandBuffer)),
  } as unknown as GPUCommandEncoder;
}

function fakeContext(): { context: GPUCanvasContext; canvasTexture: GPUTexture } {
  const canvasTexture = gpuTexture(1280, 720, 'canvas');
  return {
    canvasTexture,
    context: { getCurrentTexture: () => canvasTexture } as unknown as GPUCanvasContext,
  };
}

describe('presentation module', () => {
  beforeEach(() => {
    vi.stubGlobal('GPUTextureUsage', { TEXTURE_BINDING: 1, COPY_DST: 2, COPY_SRC: 4 });
    vi.stubGlobal('GPUBufferUsage', { UNIFORM: 1, COPY_DST: 2 });
    vi.stubGlobal('GPUShaderStage', { FRAGMENT: 2 });
  });

  afterEach(() => vi.unstubAllGlobals());

  async function createPresentation() {
    const { device, recorder } = fakeDevice();
    const { context, canvasTexture } = fakeContext();
    const presentation = Object.create(Renderer.prototype) as any;
    presentation.device = device;
    presentation.context = context;
    presentation.format = 'bgra8unorm';
    presentation.presentationPipeline = null;
    presentation.presentationBindGroupLayout = null;
    presentation.presentationBindGroup = null;
    presentation.presentationSampler = null;
    presentation.presentationUniform = null;
    presentation.presentationFinalTexture = null;
    presentation.presentationHistoryTextures = null;
    presentation.presentationHistoryBindGroups = null;
    presentation.presentationHistoryIndex = 0;
    await presentation.initializePresentation();
    presentation.attachPresentationTexture(gpuTexture(640, 360, 'final'));
    return { presentation, device, recorder, canvasTexture, context };
  }

  it('encodes one full-screen draw into the canvas', async () => {
    const { presentation, recorder, canvasTexture } = await createPresentation();

    presentation.encodePresentation(encoder(recorder));

    expect(recorder.renderPasses).toHaveLength(1);
    expect(recorder.renderPasses[0].draws).toEqual([6]);
    expect(recorder.renderPasses[0].colorAttachments[0].loadOp).toBe('clear');
    expect((recorder.renderPasses[0].colorAttachments[0].view as unknown)).toEqual({});
    expect(canvasTexture.createView).toHaveBeenCalled();
  });

  it('writes the interpolation factor into the uniform buffer', async () => {
    const { presentation, recorder } = await createPresentation();
    const factor = new Float32Array([1, 0, 0, 0]);

    presentation.writePresentationFactor(factor);

    expect(recorder.written).toHaveLength(1);
    expect(recorder.written[0][1]).toBe(0);
    expect(recorder.written[0][2]).toBe(factor);
  });

  it('returns no history while frame generation is disabled', async () => {
    const { presentation, recorder } = await createPresentation();

    expect(presentation.ensurePresentationHistory(false)).toBeNull();
    expect(recorder.textures.filter(texture => texture.label === 'Frame generation history')).toHaveLength(0);
  });

  it('seeds, captures and swaps two history textures', async () => {
    const { presentation, recorder } = await createPresentation();
    const commandEncoder = encoder(recorder);

    const history = presentation.ensurePresentationHistory(true);
    const [first, second] = recorder.textures.filter(texture => texture.label === 'Frame generation history');

    expect(history).not.toBeNull();
    history!.seed(commandEncoder);
    expect(recorder.copies.map(copy => copy.destination.texture)).toEqual([first, second]);

    history!.capture(commandEncoder);
    expect(recorder.copies.at(-1)?.destination.texture).toBe(second);

    history!.swap();
    history!.capture(commandEncoder);
    expect(recorder.copies.at(-1)?.destination.texture).toBe(first);

    presentation.releasePresentationHistory();
    expect(first.destroy).toHaveBeenCalled();
    expect(second.destroy).toHaveBeenCalled();
  });

  it('binds the history textures once they exist', async () => {
    const { presentation, recorder } = await createPresentation();
    const before = recorder.bindGroups.length;

    presentation.ensurePresentationHistory(true);

    const [first, second] = recorder.textures.filter(texture => texture.label === 'Frame generation history');
    expect(recorder.bindGroups.length).toBe(before + 2);
    expect(first.createView).toHaveBeenCalled();
    expect(second.createView).toHaveBeenCalled();
  });

  it('presents a frame with its own encoder and submit', async () => {
    const { presentation, recorder, canvasTexture } = await createPresentation();

    presentation.presentFrame(new Float32Array([0, 1, 0, 0]), 'Frame generation pause flush');

    expect(recorder.written).toHaveLength(1);
    expect(recorder.submitted).toBe(1);
    expect(recorder.renderPasses).toHaveLength(1);
    expect(canvasTexture.createView).toHaveBeenCalled();
  });
});
