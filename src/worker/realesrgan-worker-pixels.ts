import type { GeometryTile } from '../shared/realesrgan-tile-geometry';

export interface WorkerPixelsModule {
  memory: WebAssembly.Memory;
  stage_ptr: (kind: number, lenBytes: number) => number;
  compose_exec: (
    outW: number, outH: number, feather: number, ntiles: number, tileOutW: number, tileOutH: number,
  ) => void;
  compose_single_exec: (pixels: number) => void;
  compose_output_ptr: () => number;
  compose_output_len: () => number;
  downscale_exec?: (srcW: number, srcH: number, dstW: number, dstH: number) => void;
  downscale_output_ptr?: () => number;
  downscale_output_len?: () => number;
}

const PIXELS_EXPORTS = ['memory', 'stage_ptr', 'compose_exec', 'compose_single_exec', 'compose_output_ptr', 'compose_output_len'];
const PIXELS_LOAD_RETRY_COOLDOWN_MS = 60_000;

async function defaultPixelsLoader(url: string): Promise<WorkerPixelsModule> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`pixels.wasm fetch failed: ${response.status}`);
  const bytes = await response.arrayBuffer();
  const { instance } = await WebAssembly.instantiate(bytes, {});
  return instance.exports as unknown as WorkerPixelsModule;
}

function pixelsViews(mod: WorkerPixelsModule) {
  return {
    u8: () => new Uint8Array(mod.memory.buffer),
    f32: () => new Float32Array(mod.memory.buffer),
    u32: () => new Uint32Array(mod.memory.buffer),
  };
}

function takeDownscaled(
  mod: WorkerPixelsModule,
  srcWidth: number,
  srcHeight: number,
  target: { width: number; height: number } | null,
): Uint8Array | null {
  if (!target || typeof mod.downscale_exec !== 'function') return null;
  mod.downscale_exec(srcWidth, srcHeight, target.width, target.height);
  const ptr = mod.downscale_output_ptr!();
  const len = mod.downscale_output_len!();
  const expected = target.width * target.height * 4;
  if (len !== expected) throw new Error(`pixels.wasm downscale output ${len}, expected ${expected}.`);
  return pixelsViews(mod).u8().slice(ptr, ptr + len);
}

export class RealesrganWorkerPixels {
  public verbose = false;
  private wasmUrl: string | null = null;
  private module: WorkerPixelsModule | null = null;
  private downgradeLogged = false;
  private loader: ((url: string) => Promise<unknown>) | null = null;
  private loadPromise: Promise<WorkerPixelsModule | null> | null = null;
  private nextRetryAt = 0;

  public setVerbose(verbose: boolean): void {
    this.verbose = verbose;
  }

  public setWasmUrl(url: unknown): void {
    if (typeof url === 'string' && url) {
      this.wasmUrl = url;
    }
  }

  public setLoader(loader: ((url: string) => Promise<unknown>) | null): void {
    this.loader = loader;
  }

  public setModule(mod: WorkerPixelsModule | null): void {
    this.module = mod;
  }

  public resetForTests(): void {
    this.wasmUrl = null;
    this.module = null;
    this.loadPromise = null;
    this.nextRetryAt = 0;
    this.downgradeLogged = false;
  }

  public async ensureModule(): Promise<WorkerPixelsModule | null> {
    if (this.module) return this.module;
    if (this.loadPromise) return this.loadPromise;
    if (Date.now() < this.nextRetryAt) return null;
    this.loadPromise = this.loadModule().finally(() => {
      this.loadPromise = null;
    });
    return this.loadPromise;
  }

  public disable(error: unknown): void {
    if (this.module !== null) {
      if (!this.downgradeLogged) {
        this.downgradeLogged = true;
        if (this.verbose) console.warn('[RealESRGAN worker] pixels.wasm failed; JS compose fallback for this worker life', error);
      }
      this.module = null;
    }
  }

  public composeSingle(
    mod: WorkerPixelsModule,
    rgb: Float32Array,
    width: number,
    height: number,
    downscaleTarget: { width: number; height: number } | null,
  ): { rgba: Uint8Array; downscaled: boolean } {
    const views = pixelsViews(mod);
    const staged = mod.stage_ptr(0, rgb.byteLength);
    views.u8().set(new Uint8Array(rgb.buffer as ArrayBuffer, rgb.byteOffset, rgb.byteLength), staged);
    mod.compose_single_exec(width * height);
    const downscaled = takeDownscaled(mod, width, height, downscaleTarget);
    if (downscaled) return { rgba: downscaled, downscaled: true };
    const ptr = mod.compose_output_ptr();
    const len = mod.compose_output_len();
    if (len !== width * height * 4) throw new Error(`pixels.wasm single output ${len}, expected ${width * height * 4}.`);
    return { rgba: pixelsViews(mod).u8().slice(ptr, ptr + len), downscaled: false };
  }

  public composeMulti(
    mod: WorkerPixelsModule,
    batched: Float32Array,
    planTiles: ReadonlyArray<GeometryTile>,
    tileOutW: number,
    tileOutH: number,
    outWidth: number,
    outHeight: number,
    featherWindow: number,
    downscaleTarget: { width: number; height: number } | null,
  ): { rgba: Uint8Array; downscaled: boolean } {
    const views = pixelsViews(mod);
    const batchOff = mod.stage_ptr(0, batched.byteLength);
    views.u8().set(new Uint8Array(batched.buffer, batched.byteOffset, batched.byteLength), batchOff);
    const descs = new Uint32Array(planTiles.length * 2);
    planTiles.forEach((tile, index) => {
      descs[index * 2] = tile.x * 4;
      descs[index * 2 + 1] = tile.y * 4;
    });
    const descOff = mod.stage_ptr(1, descs.byteLength);
    views.u32().set(descs, descOff / 4);
    mod.compose_exec(outWidth, outHeight, featherWindow, planTiles.length, tileOutW, tileOutH);
    const downscaled = takeDownscaled(mod, outWidth, outHeight, downscaleTarget);
    if (downscaled) return { rgba: downscaled, downscaled: true };
    const ptr = mod.compose_output_ptr();
    const len = mod.compose_output_len();
    if (len !== outWidth * outHeight * 4) {
      throw new Error(`pixels.wasm multi output ${len}, expected ${outWidth * outHeight * 4}.`);
    }
    return { rgba: pixelsViews(mod).u8().slice(ptr, ptr + len), downscaled: false };
  }

  private async loadModule(): Promise<WorkerPixelsModule | null> {
    try {
      if (!this.wasmUrl) return null;
      const load = this.loader ?? defaultPixelsLoader;
      const loaded: unknown = await load(this.wasmUrl);
      for (const name of PIXELS_EXPORTS) {
        if (!loaded || typeof (loaded as Record<string, unknown>)[name] === 'undefined') {
          throw new Error(`pixels.wasm missing export ${name}`);
        }
      }
      this.module = loaded as WorkerPixelsModule;
    } catch (error) {
      if (this.verbose) console.warn('[RealESRGAN worker] pixels.wasm unavailable; JS compose fallback', error);
      this.module = null;
      this.nextRetryAt = Date.now() + PIXELS_LOAD_RETRY_COOLDOWN_MS;
    }
    return this.module;
  }
}

export const workerPixels = new RealesrganWorkerPixels();
