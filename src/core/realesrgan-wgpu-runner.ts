import type { TextureUpdate } from '../shared/realesrgan-regions';
import type { ContentRect } from '../shared/realesrgan-letterbox';
import { log } from '../utils/logger';
import { MAX_INPUT_PIXELS, RealEsrganWgpuEngine } from './realesrgan-wgpu-engine';
import type { RealEsrganFrameResult, RealEsrganInferenceRunner } from './realesrgan-runner';

const WEIGHTS_PATH = 'models/realesrgan/realesrgan-wgsl-weights.bin';

interface RealEsrganWgslRunnerOptions {
  resolveUrl?: (path: string) => string;
  fetchImpl?: (url: string) => Promise<Response>;
  device?: GPUDevice | undefined;
}

export class RealEsrganWgslRunner implements RealEsrganInferenceRunner {
  public readonly kind = 'wgpu' as const;
  public readonly maxInFlight = 1;
  public readonly maxFrameDim = 2048;
  public readonly maxTexturePixels = MAX_INPUT_PIXELS;
  public onFramePath: ((path: string) => void) | null = null;

  private constructor(
    private readonly engine: RealEsrganWgpuEngine,
    public readonly precision: 'fp16' | 'fp32',
  ) {}

  public static async create(options: RealEsrganWgslRunnerOptions = {}): Promise<RealEsrganInferenceRunner | null> {
    try {
      const device = options.device;
      if (!device) return null;
      const resolveUrl = options.resolveUrl ?? ((path: string) => chrome.runtime.getURL(path));
      const fetchImpl = options.fetchImpl ?? ((url: string) => fetch(url));
      const response = await fetchImpl(resolveUrl(WEIGHTS_PATH));
      if (!response.ok) {
        log.debug('[wgpu-sr] weights fetch failed', response.status);
        return null;
      }
      const weights = await response.arrayBuffer();
      const engine = await RealEsrganWgpuEngine.create(device, weights);
      if (!engine) return null;
      return new RealEsrganWgslRunner(engine, device.features.has('shader-f16') ? 'fp16' : 'fp32');
    } catch (error) {
      log.debug('[wgpu-sr] runner creation failed', error);
      return null;
    }
  }

  public get supportsDenseQueue(): boolean {
    return this.engine.supportsDenseQueue;
  }

  public async runTexture(
    pixels: GPUBuffer,
    output: GPUTexture,
    crop: ContentRect,
    changed: TextureUpdate,
    onSubmitted?: () => void,
  ): Promise<void> {
    await this.engine.runTexture(pixels, output, crop, changed, onSubmitted);
    this.onFramePath?.('wgpu-sr-texture');
  }

  public async runFrame(
    _modelUrl: string,
    _modelUrlFp16: string | null,
    width: number,
    height: number,
    data: Float32Array,
  ): Promise<RealEsrganFrameResult> {
    const result = await this.engine.runPlanar(data, width, height);
    this.onFramePath?.('wgpu-sr-planar');
    return { data: result.data, width: result.width, height: result.height };
  }

  public async runFrameRgbaInput(
    _modelUrl: string,
    _modelUrlFp16: string | null,
    width: number,
    height: number,
    data: Uint8Array,
  ): Promise<RealEsrganFrameResult> {
    const result = await this.engine.runRgba(data, width, height);
    this.onFramePath?.('wgpu-sr-rgba');
    return { data: result.data, width: result.width, height: result.height };
  }
}
