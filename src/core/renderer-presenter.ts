import { adaptivePresentationWGSL, fullscreenQuadWGSL } from './renderer-presentation';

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

  public destroy(): void {
    this.bindGroup = null;
  }
}
