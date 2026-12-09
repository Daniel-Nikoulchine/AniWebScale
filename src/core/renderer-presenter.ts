import type { FrameGenerationHistory } from './frame-generation';
import { PresentationHistory } from './presentation-history';
import { adaptivePresentationWGSL, fullscreenQuadWGSL } from './renderer-presentation';
import { log } from '../utils/logger';

interface RendererPresenterDeps {
  device: () => GPUDevice;
  context: () => GPUCanvasContext;
  format: () => GPUTextureFormat;
}

export class RendererPresenter {
  public pipeline: GPURenderPipeline | null = null;
  public bindGroupLayout: GPUBindGroupLayout | null = null;
  public bindGroup: GPUBindGroup | null = null;
  public sampler: GPUSampler | null = null;
  public uniform: GPUBuffer | null = null;
  public finalTexture: GPUTexture | null = null;
  public history: PresentationHistory | null = null;

  constructor(private readonly deps: RendererPresenterDeps) {}

  public async initialize(): Promise<void> {
    const device = this.deps.device();
    this.bindGroupLayout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: {} },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: {} },
        { binding: 3, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      ],
    });
    this.pipeline = await device.createRenderPipelineAsync({
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.bindGroupLayout] }),
      vertex: {
        module: device.createShaderModule({ code: fullscreenQuadWGSL }),
        entryPoint: 'vertexMain',
      },
      fragment: {
        module: device.createShaderModule({ code: adaptivePresentationWGSL }),
        entryPoint: 'fragmentMain',
        targets: [{ format: this.deps.format() }],
      },
      primitive: { topology: 'triangle-list' },
    });
    this.sampler = device.createSampler({
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
      minFilter: 'linear',
      magFilter: 'linear',
    });
    this.uniform = device.createBuffer({
      label: 'Frame interpolation factor',
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.bindCurrent();
  }

  public attachTexture(finalTexture: GPUTexture): void {
    this.finalTexture = finalTexture;
    this.releaseHistory();
    this.bindCurrent();
  }

  public ensureHistory(enabled: boolean): FrameGenerationHistory | null {
    if (!enabled || !this.finalTexture) return null;
    const history = this.history ??= new PresentationHistory({
      device: this.deps.device(),
      sourceTexture: () => this.finalTexture,
      presentationResources: () => (this.bindGroupLayout && this.sampler && this.uniform)
        ? {
            layout: this.bindGroupLayout,
            sampler: this.sampler,
            uniform: this.uniform,
          }
        : null,
      onBind: () => this.bindCurrent(),
    });
    return history.ensure(this.finalTexture);
  }

  public releaseHistory(): void {
    this.history?.release();
    this.history = null;
  }

  public bindCurrent(): void {
    const history = this.history?.currentBindGroup() ?? null;
    if (history) {
      this.bindGroup = history;
      return;
    }
    if (!this.finalTexture || !this.bindGroupLayout || !this.sampler || !this.uniform) {
      this.bindGroup = null;
      return;
    }
    this.bindGroup = this.deps.device().createBindGroup({
      layout: this.bindGroupLayout,
      entries: [
        { binding: 0, resource: this.sampler },
        { binding: 1, resource: this.finalTexture.createView() },
        { binding: 2, resource: this.finalTexture.createView() },
        { binding: 3, resource: { buffer: this.uniform } },
      ],
    });
  }

  public writeFactor(factor: Float32Array<ArrayBuffer>): void {
    if (!this.uniform) return;
    this.deps.device().queue.writeBuffer(this.uniform, 0, factor);
  }

  public encode(encoder: GPUCommandEncoder): void {
    if (!this.pipeline || !this.bindGroup) return;
    const renderPass = encoder.beginRenderPass({
      colorAttachments: [{
        view: this.deps.context().getCurrentTexture().createView(),
        clearValue: { r: 0, g: 0, b: 0, a: 1 },
        loadOp: 'clear',
        storeOp: 'store',
      }],
    });
    renderPass.setPipeline(this.pipeline);
    renderPass.setBindGroup(0, this.bindGroup);
    renderPass.draw(6);
    renderPass.end();
  }

  public present(factor: Float32Array<ArrayBuffer>, label: string): void {
    this.writeFactor(factor);
    const encoder = this.deps.device().createCommandEncoder({ label });
    this.encode(encoder);
    this.deps.device().queue.submit([encoder.finish()]);
  }

  public destroy(): void {
    this.releaseHistory();
    try {
      this.uniform?.destroy();
    } catch (error) { log.debug('[Renderer] Presentation uniform destroy failed', error); }
    this.uniform = null;
    this.bindGroup = null;
  }
}
