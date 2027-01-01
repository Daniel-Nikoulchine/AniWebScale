import type { TextureUpdate } from '../shared/realesrgan-regions';
import type { ContentRect } from '../shared/realesrgan-letterbox';
import { log } from '../utils/logger';
import { RealEsrganWgpuEngine } from './realesrgan-wgpu-engine';
import type { RealEsrganFrameResult, RealEsrganInferenceRunner } from './realesrgan-runner';

const WEIGHTS_PATH = 'models/realesrgan/realesrgan-wgsl-weights.bin';
const weightsCache = new Map<string, Promise<ArrayBuffer>>();

function loadWeights(url: string, fetchImpl: (url: string) => Promise<Response>): Promise<ArrayBuffer> {
  const cached = weightsCache.get(url);
  if (cached) return cached;
  const load = fetchImpl(url).then(response => {
    if (!response.ok) throw new Error(`weights fetch failed: ${response.status}`);
    return response.arrayBuffer();
  });
  weightsCache.set(url, load);
  void load.catch(() => {
    if (weightsCache.get(url) === load) weightsCache.delete(url);
  });
  return load;
}

interface RealEsrganWgslRunnerOptions {
  resolveUrl?: (path: string) => string;
  fetchImpl?: (url: string) => Promise<Response>;
  device?: GPUDevice | undefined;
}

export class RealEsrganWgslRunner implements RealEsrganInferenceRunner {
  public readonly kind = 'wgpu' as const;
  public readonly maxInFlight = 1;
  public get maxFrameDim(): number { return this.engine.maxInputDim; }
  public get maxTexturePixels(): number { return this.engine.maxInputPixels; }
  public onFramePath: ((path: string) => void) | null = null;

  private constructor(
    private readonly engine: RealEsrganWgpuEngine,
    public readonly precision: 'fp16' | 'fp32',
  ) {}

  public destroy(): void {
    this.engine.destroy();
  }

  public static async create(options: RealEsrganWgslRunnerOptions = {}): Promise<RealEsrganInferenceRunner | null> {
    try {
      const device = options.device;
      if (!device) return null;
      const resolveUrl = options.resolveUrl ?? ((path: string) => chrome.runtime.getURL(path));
      const fetchImpl = options.fetchImpl ?? ((url: string) => fetch(url));
      let weights: ArrayBuffer;
      try {
        weights = await loadWeights(resolveUrl(WEIGHTS_PATH), fetchImpl);
      } catch (error) {
        log.debug('[wgpu-sr] weights fetch failed', error);
        return null;
      }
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
    width: number,
    height: number,
    data: Float32Array,
  ): Promise<RealEsrganFrameResult> {
    const result = await this.engine.runPlanar(data, width, height);
    this.onFramePath?.('wgpu-sr-planar');
    return { data: result.data, width: result.width, height: result.height };
  }

  public async runFrameRgba(
    width: number,
    height: number,
    data: Uint8Array,
  ): Promise<RealEsrganFrameResult> {
    if (data.length !== width * height * 4) {
      throw new Error(`wgpu-sr RGBA frame holds ${data.length} bytes; expected ${width * height * 4}.`);
    }
    const result = await this.engine.runRgba(data, width, height);
    this.onFramePath?.('wgpu-sr-rgba');
    return { data: result.data, width: result.width, height: result.height };
  }
}
