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
  fragmentEntries: string[];
  submitted: number;
  textures: GPUTexture[];
}

function fakeDevice(): { device: GPUDevice; recorder: Recorder } {
  const recorder: Recorder = {
    bindGroups: [],
    renderPasses: [],
    copies: [],
    written: [],
    fragmentEntries: [],
    submitted: 0,
    textures: [],
  };
  const device = {
    createBindGroupLayout: vi.fn(() => ({} as GPUBindGroupLayout)),
    createPipelineLayout: vi.fn(() => ({} as GPUPipelineLayout)),
    createShaderModule: vi.fn(() => ({} as GPUShaderModule)),
    createRenderPipelineAsync: vi.fn(async (descriptor: GPURenderPipelineDescriptor) => ({
      label: descriptor.fragment?.entryPoint,
    } as GPURenderPipeline)),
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
        setPipeline: (pipeline: GPURenderPipeline) => recorder.fragmentEntries.push(pipeline.label),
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
    presentation.presentationFinalTexture = null;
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

  it('uses the half-size filter only when both axes shrink exactly by two', async () => {
    const { presentation, recorder } = await createPresentation();
    for (const [width, height] of [[2559, 1440], [2560, 1440], [2560, 1441]]) {
      presentation.attachPresentationTexture(gpuTexture(width, height));
      presentation.encodePresentation(encoder(recorder));
    }
    expect(recorder.fragmentEntries).toEqual(['fragmentMain', 'halfSizeMain', 'fragmentMain']);
  });
});
