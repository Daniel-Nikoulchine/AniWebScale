import { decideCropPaste } from '../shared/realesrgan-frame-decision';
import { contentRectKey, type ContentRect } from '../shared/realesrgan-letterbox';
import {
  composeTileResults,
  isSingleFullCoverTile,
  rgbPlanarToPaddedRgba,
  type TiledInferenceResult,
} from '../shared/realesrgan-tensor';
import { RealEsrganGpuComposer } from './realesrgan-compose';
import { composeRgbaTilesWasm, readyPixelsModule } from '../shared/pixels-wasm';
import type { PipelineGpuDevice } from './pipeline-types';
import { FATAL_INFERENCE_FAILURES } from './realesrgan-pipeline-helpers';
import type { RealEsrganBufferPool } from '../shared/realesrgan-buffer-pool';
import { log } from '../utils/logger';

export class RealEsrganPipelineOutput {
  private readonly device: PipelineGpuDevice;
  private readonly outputTexture: GPUTexture;
  private readonly outputWidth: number;
  private readonly outputHeight: number;
  private readonly inferenceWidth: number;
  private readonly inferenceHeight: number;
  private readonly pool: RealEsrganBufferPool;
  private readonly notePresentedDropped: () => void;
  private composer: RealEsrganGpuComposer | null;
  private gpuComposeFailures = 0;
  private cropBarsKey: string | null = null;
  private consecutiveCropSkips = 0;

  constructor(
    device: PipelineGpuDevice,
    outputTexture: GPUTexture,
    outputWidth: number,
    outputHeight: number,
    inferenceWidth: number,
    inferenceHeight: number,
    pool: RealEsrganBufferPool,
    notePresentedDropped: () => void,
  ) {
    this.device = device;
    this.outputTexture = outputTexture;
    this.outputWidth = outputWidth;
    this.outputHeight = outputHeight;
    this.inferenceWidth = inferenceWidth;
    this.inferenceHeight = inferenceHeight;
    this.pool = pool;
    this.notePresentedDropped = notePresentedDropped;
    this.composer = RealEsrganGpuComposer.tryCreate(device as unknown as GPUDevice, outputTexture);
  }

  private withCpuComposedTiles(
    tiled: TiledInferenceResult,
    present: (composed: ReturnType<typeof composeTileResults>) => boolean,
  ): boolean {
    if (isSingleFullCoverTile(tiled)) {
      return present(composeTileResults(tiled));
    }
    const outPixels = tiled.outWidth * tiled.outHeight;
    const accumulatorBuffer = this.pool.acquire(3 * outPixels * 4);
    try {
      let composed: ReturnType<typeof composeTileResults>;
      try {
        composed = composeTileResults(tiled, new Float32Array(accumulatorBuffer));
      } catch (error) {
        log.warn('[RealESRGAN] CPU compose unavailable; dropping frame', error);
        this.notePresentedDropped();
        return false;
      }
      return present(composed);
    } finally {
      this.pool.release(accumulatorBuffer);
    }
  }

  public writeComposedResult(tiled: TiledInferenceResult): boolean {
    if (this.composer) {
      try {
        if (this.composer.compose(tiled.tiles, tiled.outWidth, tiled.outHeight, tiled.featherWindow)) {
          this.gpuComposeFailures = 0;
          return true;
        }
      } catch (error) {
        this.gpuComposeFailures += 1;
        if (this.gpuComposeFailures >= 3) {
          log.warn('[RealESRGAN] GPU compose failed repeatedly; retiring the composer', error);
          try {
            this.composer.destroy();
          } catch { void 0; }
          this.composer = null;
        } else {
          log.warn('[RealESRGAN] GPU compose failed for this frame; using CPU composer', error);
        }
      }
    }
    if (!isSingleFullCoverTile(tiled)
        && tiled.outWidth === this.outputWidth && tiled.outHeight === this.outputHeight) {
      const module = readyPixelsModule();
      if (module) {
        const rgba = composeRgbaTilesWasm(
          module, tiled.tiles, tiled.outWidth, tiled.outHeight, tiled.featherWindow,
        );
        if (rgba) {
          this.writeRgbaResult(rgba, tiled.outWidth, tiled.outHeight);
          return false;
        }
      }
    }
    return this.withCpuComposedTiles(tiled, composed => {
      this.writeResult(composed.rgb, composed.width, composed.height);
      return false;
    });
  }

  public writeRgbaResult(rgba: Uint8Array<ArrayBuffer>, width: number, height: number): void {
    this.cropBarsKey = null;
    this.consecutiveCropSkips = 0;
    this.writeRgbaSubview(rgba, width, height, 0, 0);
  }

  private writeRgbaSubview(rgba: Uint8Array<ArrayBuffer>, width: number, height: number, ox: number, oy: number): void {
    this.device.queue.writeTexture(
      { texture: this.outputTexture, origin: { x: ox, y: oy } },
      rgba,
      { bytesPerRow: width * 4, rowsPerImage: height },
      [width, height, 1],
    );
  }

  public presentCroppedResult(
    rgba: Uint8Array<ArrayBuffer>,
    width: number,
    height: number,
    crop: ContentRect,
    targetWidth: number,
    targetHeight: number,
  ): void {
    const outW = this.outputWidth;
    const outH = this.outputHeight;
    const targeted = targetWidth > 0 && targetHeight > 0;
    const rw = targeted ? targetWidth : width;
    const rh = targeted ? targetHeight : height;
    if (width !== rw || height !== rh) {
      throw new Error(`RealESRGAN crop result ${width}x${height} does not match `
        + `its transport target ${rw}x${rh}.`);
    }
    const decision = decideCropPaste(
      crop, this.inferenceWidth, this.inferenceHeight, outW, outH, rw, rh,
    );
    if (decision.kind === 'skip') {
      this.notePresentedDropped();
      this.consecutiveCropSkips += 1;
      if (this.consecutiveCropSkips >= FATAL_INFERENCE_FAILURES) {
        throw new Error(`RealESRGAN crop result ${rw}x${rh} cannot be presented `
          + `in ${outW}x${outH} (${this.consecutiveCropSkips} consecutive skips).`);
      }
      return;
    }
    this.consecutiveCropSkips = 0;
    const { ox, oy } = decision.paste;
    this.writeRgbaSubview(rgba, width, height, ox, oy);
    this.ensureCropBarsFilled(crop, ox, oy, rw, rh);
  }

  private ensureCropBarsFilled(crop: ContentRect, ox: number, oy: number, rw: number, rh: number): void {
    const key = `${this.outputWidth}x${this.outputHeight}:${contentRectKey(crop)}`;
    if (this.cropBarsKey === key) return;
    const outW = this.outputWidth;
    const outH = this.outputHeight;
    const bars: Array<[number, number, number, number]> = [
      [0, 0, outW, oy],
      [0, oy + rh, outW, outH - oy - rh],
      [0, oy, ox, rh],
      [ox + rw, oy, outW - ox - rw, rh],
    ];
    for (const [bx, by, bw, bh] of bars) {
      if (bw <= 0 || bh <= 0) continue;
      this.writeBlackRect(bx, by, bw, bh);
    }
    this.cropBarsKey = key;
  }

  private writeBlackRect(x: number, y: number, width: number, height: number): void {
    const bytesPerRow = width * 4;
    const black = new Uint8Array(bytesPerRow * height);
    for (let row = 0; row < height; row += 1) {
      const base = row * bytesPerRow;
      for (let col = 0; col < width; col += 1) black[base + col * 4 + 3] = 255;
    }
    this.device.queue.writeTexture(
      { texture: this.outputTexture, origin: { x, y } },
      black,
      { bytesPerRow, rowsPerImage: height },
      [width, height, 1],
    );
  }

  public writeCroppedComposedResult(tiled: TiledInferenceResult, crop: ContentRect): boolean {
    if (!isSingleFullCoverTile(tiled)) {
      const module = readyPixelsModule();
      if (module) {
        const rgba = composeRgbaTilesWasm(
          module, tiled.tiles, tiled.outWidth, tiled.outHeight, tiled.featherWindow,
        );
        if (rgba) {
          this.presentCroppedResult(rgba, tiled.outWidth, tiled.outHeight, crop, 0, 0);
          return false;
        }
      }
    }
    return this.withCpuComposedTiles(tiled, composed => {
      const tightRowBytes = composed.width * 4;
      const rgbaBuffer = this.pool.acquire(tightRowBytes * composed.height);
      try {
        const rgba = rgbPlanarToPaddedRgba(
          composed.rgb, composed.width, composed.height, tightRowBytes, new Uint8Array(rgbaBuffer),
        );
        this.presentCroppedResult(rgba, composed.width, composed.height, crop, 0, 0);
      } finally {
        this.pool.release(rgbaBuffer);
      }
      return false;
    });
  }

  private writeResult(planarRgb: Float32Array, width: number, height: number): void {
    this.cropBarsKey = null;
    if (width !== this.outputWidth || height !== this.outputHeight) {
      this.stretchNearestNeighbor(planarRgb, width, height);
      return;
    }
    const bytesPerRow = width * 4;
    const uploadBuffer = this.pool.acquire(bytesPerRow * height);
    try {
      const rgba = rgbPlanarToPaddedRgba(planarRgb, width, height, bytesPerRow, new Uint8Array(uploadBuffer));
      this.device.queue.writeTexture(
        { texture: this.outputTexture },
        rgba,
        { bytesPerRow, rowsPerImage: height },
        [width, height, 1],
      );
    } finally {
      this.pool.release(uploadBuffer);
    }
  }

  public stretchNearestNeighbor(planarRgb: Float32Array, width: number, height: number): void {
    const outW = this.outputWidth;
    const outH = this.outputHeight;
    const bytesPerRow = outW * 4;
    const uploadBuffer = this.pool.acquire(bytesPerRow * outH);
    try {
      const rgba = new Uint8Array(uploadBuffer);
      const srcPixels = width * height;
      const sxScale = width / outW;
      const syScale = height / outH;
      for (let y = 0; y < outH; y += 1) {
        const srcY = Math.min(height - 1, (y * syScale) | 0);
        const srcRow = srcY * width;
        const dstOff = y * bytesPerRow;
        for (let x = 0; x < outW; x += 1) {
          const srcX = Math.min(width - 1, (x * sxScale) | 0);
          const srcIdx = srcRow + srcX;
          const r = Math.round(Math.min(1, Math.max(0, planarRgb[srcIdx]!)) * 255);
          const g = Math.round(Math.min(1, Math.max(0, planarRgb[srcIdx + srcPixels]!)) * 255);
          const b = Math.round(Math.min(1, Math.max(0, planarRgb[srcIdx + 2 * srcPixels]!)) * 255);
          const o = dstOff + x * 4;
          rgba[o] = r; rgba[o + 1] = g; rgba[o + 2] = b; rgba[o + 3] = 255;
        }
      }
      this.device.queue.writeTexture(
        { texture: this.outputTexture },
        rgba,
        { bytesPerRow, rowsPerImage: outH },
        [outW, outH, 1],
      );
    } finally {
      this.pool.release(uploadBuffer);
    }
  }

  public destroy(): void {
    try {
      this.composer?.destroy();
    } catch { void 0; }
    this.composer = null;
  }
}