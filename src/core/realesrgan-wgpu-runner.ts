import { log } from '../utils/logger';
import { RealEsrganWgpuEngine } from './realesrgan-wgpu-engine';
import type { RealEsrganFrameResult, RealEsrganInferenceRunner } from './realesrgan-runner';

const WEIGHTS_PATH = 'models/realesrgan/realesrgan-wgsl-weights.bin';

export interface RealEsrganWgslRunnerOptions {
  resolveUrl?: (path: string) => string;
  fetchImpl?: (url: string) => Promise<Response>;
  requestAdapter?: () => Promise<GPUAdapter | null>;
}

export class RealEsrganWgslRunner implements RealEsrganInferenceRunner {
  public readonly kind = 'wgpu' as const;
  public readonly maxInFlight = 1;
  public readonly maxFrameDim = 2048;
  public onFramePath: ((path: string) => void) | null = null;

  private constructor(private readonly engine: RealEsrganWgpuEngine) {}

  public static async create(options: RealEsrganWgslRunnerOptions = {}): Promise<RealEsrganInferenceRunner | null> {
    try {
      const gpu = (globalThis as { navigator?: Navigator }).navigator?.gpu;
      if (!gpu || typeof gpu.requestAdapter !== 'function') return null;
      const requestAdapter = options.requestAdapter ?? (() => gpu.requestAdapter({ powerPreference: 'high-performance' }));
      const adapter = await requestAdapter();
      if (!adapter) return null;
      const device = await adapter.requestDevice({
        requiredFeatures: adapter.features.has('shader-f16') ? ['shader-f16'] : [],
      });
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
      return new RealEsrganWgslRunner(engine);
    } catch (error) {
      log.debug('[wgpu-sr] runner creation failed', error);
      return null;
    }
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
