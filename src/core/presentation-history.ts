import type { FrameGenerationHistory } from './frame-generation';
import { log } from '../utils/logger';

interface PresentationHistoryDeps {
  device: GPUDevice;
  sourceTexture: () => GPUTexture | null;
  presentationResources: () => {
    layout: GPUBindGroupLayout;
    sampler: GPUSampler;
    uniform: GPUBuffer;
  } | null;
  onBind: () => void;
}

export class PresentationHistory {
  private textures: [GPUTexture, GPUTexture] | null = null;
  private bindGroups: [GPUBindGroup, GPUBindGroup] | null = null;
  private index = 0;

  constructor(private readonly deps: PresentationHistoryDeps) {}

  ensure(finalTexture: GPUTexture): FrameGenerationHistory {
    this.release();
    const descriptor: GPUTextureDescriptor = {
      label: 'Frame generation history',
      size: [finalTexture.width, finalTexture.height, 1],
      format: finalTexture.format,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    };
    const first = this.deps.device.createTexture(descriptor);
    const second = this.deps.device.createTexture(descriptor);
    this.textures = [first, second];
    this.bindGroups = [
      this.createBindGroup(first, second),
      this.createBindGroup(second, first),
    ];
    this.index = 0;
    this.deps.onBind();
    return {
      seed: encoder => {
        this.copyTo(encoder, first);
        this.copyTo(encoder, second);
      },
      capture: encoder => {
        if (!this.textures) return;
        this.copyTo(encoder, this.textures[this.index === 0 ? 1 : 0]);
      },
      swap: () => {
        this.index = this.index === 0 ? 1 : 0;
        this.deps.onBind();
      },
    };
  }

  release(): void {
    for (const texture of this.textures ?? []) {
      try {
        texture.destroy();
      } catch (error) { log.debug('[Renderer] Presentation history texture destroy failed', error); }
    }
    this.textures = null;
    this.bindGroups = null;
    this.index = 0;
  }

  currentBindGroup(): GPUBindGroup | null {
    return this.bindGroups?.[this.index] ?? null;
  }

  private createBindGroup(previous: GPUTexture, current: GPUTexture): GPUBindGroup {
    const resources = this.deps.presentationResources();
    if (!resources) throw new Error('Presentation resources are not initialized for history bind groups.');
    return this.deps.device.createBindGroup({
      layout: resources.layout,
      entries: [
        { binding: 0, resource: resources.sampler },
        { binding: 1, resource: previous.createView() },
        { binding: 2, resource: current.createView() },
        { binding: 3, resource: { buffer: resources.uniform } },
      ],
    });
  }

  private copyTo(encoder: GPUCommandEncoder, target: GPUTexture): void {
    const source = this.deps.sourceTexture();
    if (!source) return;
    encoder.copyTextureToTexture(
      { texture: source },
      { texture: target },
      [source.width, source.height, 1],
    );
  }
}
