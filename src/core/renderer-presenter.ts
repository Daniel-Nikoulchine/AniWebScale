import { adaptivePresentationWGSL, fullscreenQuadWGSL } from './renderer-presentation';

interface RendererPresenterDeps {
  device: () => GPUDevice;
  context: () => GPUCanvasContext;
  format: () => GPUTextureFormat;
}

export class RendererPresenter {
  public pipeline: GPURenderPipeline | null = null;
  private halfSizePipeline: GPURenderPipeline | null = null;
  public bindGroupLayout: GPUBindGroupLayout | null = null;
  public bindGroup: GPUBindGroup | null = null;
  public sampler: GPUSampler | null = null;
  public finalTexture: GPUTexture | null = null;

  constructor(private readonly deps: RendererPresenterDeps) {}

  public async initialize(): Promise<void> {
    const device = this.deps.device();
    this.bindGroupLayout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: {} },
      ],
    });
    const layout = device.createPipelineLayout({ bindGroupLayouts: [this.bindGroupLayout] });
    const vertex = device.createShaderModule({ code: fullscreenQuadWGSL });
    const fragment = device.createShaderModule({ code: adaptivePresentationWGSL });
    const createPipeline = (entryPoint: string) => device.createRenderPipelineAsync({
      layout,
      vertex: { module: vertex, entryPoint: 'vertexMain' },
      fragment: { module: fragment, entryPoint, targets: [{ format: this.deps.format() }] },
      primitive: { topology: 'triangle-list' },
    });
    [this.pipeline, this.halfSizePipeline] = await Promise.all([
      createPipeline('fragmentMain'),
      createPipeline('halfSizeMain'),
    ]);
    this.sampler = device.createSampler({
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
      minFilter: 'linear',
      magFilter: 'linear',
    });
    this.bindCurrent();
  }

  public attachTexture(finalTexture: GPUTexture): void {
    this.finalTexture = finalTexture;
    this.bindCurrent();
  }

  public bindCurrent(): void {
    if (!this.finalTexture || !this.bindGroupLayout || !this.sampler) {
      this.bindGroup = null;
      return;
    }
    this.bindGroup = this.deps.device().createBindGroup({
      layout: this.bindGroupLayout,
      entries: [
        { binding: 0, resource: this.sampler },
        { binding: 1, resource: this.finalTexture.createView() },
      ],
    });
  }

  public encode(encoder: GPUCommandEncoder): void {
    if (!this.pipeline || !this.bindGroup) return;
    const target = this.deps.context().getCurrentTexture();
    const halfSize = this.finalTexture?.width === target.width * 2
      && this.finalTexture.height === target.height * 2;
    const renderPass = encoder.beginRenderPass({
      colorAttachments: [{
        view: target.createView(),
        clearValue: { r: 0, g: 0, b: 0, a: 1 },
        loadOp: 'clear',
        storeOp: 'store',
      }],
    });
    renderPass.setPipeline(halfSize && this.halfSizePipeline ? this.halfSizePipeline : this.pipeline);
    renderPass.setBindGroup(0, this.bindGroup);
    renderPass.draw(6);
    renderPass.end();
  }

  public destroy(): void {
    this.pipeline = null;
    this.halfSizePipeline = null;
    this.bindGroup = null;
  }
}
