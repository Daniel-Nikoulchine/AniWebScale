import type { RealEsrganBufferPool } from '../shared/realesrgan-buffer-pool';
import { planUpload } from '../shared/realesrgan-readback';
import { contentRectKey, type ContentRect } from '../shared/realesrgan-letterbox';
import { decideCropPaste } from '../shared/realesrgan-frame-decision';
import {
  composeTileResults,
  isSingleFullCoverTile,
  rgbPlanarToPaddedRgba,
  type TiledInferenceResult,
} from '../shared/realesrgan-tensor';
import type { RealEsrganGpuComposer } from './realesrgan-compose';
import type { PipelineGpuDevice } from './pipeline-types';

export const FATAL_INFERENCE_FAILURES = 4;

export interface RealEsrganOutputWriterHost {
  readonly device: PipelineGpuDevice;
  readonly outputTexture: GPUTexture;
  readonly outputWidth: number;
  readonly outputHeight: number;
  readonly inputWidth: number;
  readonly inputHeight: number;
  readonly inferenceWidth: number;
  readonly inferenceHeight: number;
  readonly pool: RealEsrganBufferPool;
  readonly primePipeline: GPURenderPipeline;
  readonly primeBindGroup: GPUBindGroup;
  isDestroyed(): boolean;
  isFirstResultLanded(): boolean;
  notePresentedDropped(): void;
}

export class RealEsrganOutputWriter {
  private composer: RealEsrganGpuComposer | null;
  private gpuComposeFailures = 0;
  private primed = false;
  private cropBarsKey: string | null = null;
  private consecutiveCropSkips = 0;

  constructor(
    private readonly host: RealEsrganOutputWriterHost,
    composer: RealEsrganGpuComposer | null,
  ) {
    this.composer = composer;
  }

  public primeOutputTexture(encoder: GPUCommandEncoder, frameCounter: number): void {
    if (this.host.isDestroyed()) return;
    if (this.primed && this.host.isFirstResultLanded()) return;
    this.primed = true;
    try {
      if (frameCounter <= 2) {
        console.info('[RealESRGAN] priming output', this.host.outputTexture.width, 'x', this.host.outputTexture.height,
          'from', this.host.inputWidth, 'x', this.host.inputHeight, 'fmt', this.host.outputTexture.format);
      }
      this.host.device.pushErrorScope('validation');
      try {
        const renderPass = encoder.beginRenderPass({
          colorAttachments: [{
            view: this.host.outputTexture.createView(),
            loadOp: 'clear',
            clearValue: { r: 0, g: 0, b: 0, a: 1 },
            storeOp: 'store',
          }],
        });
        renderPass.setPipeline(this.host.primePipeline);
        renderPass.setBindGroup(0, this.host.primeBindGroup);
        renderPass.draw(6);
        renderPass.end();
      } finally {
        void this.host.device.popErrorScope().then(error => {
          if (error) console.warn('[RealESRGAN] prime validation error:', error.message);
        }, () => undefined);
      }
    } catch (error) {
      console.warn('[RealESRGAN] output texture priming failed; first frames may be black', error);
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
          console.warn('[RealESRGAN] GPU compose failed repeatedly; retiring the composer', error);
          try {
            this.composer.destroy();
          } catch { void 0; }
          this.composer = null;
        } else {
          console.warn('[RealESRGAN] GPU compose failed for this frame; using CPU composer', error);
        }
      }
    }
    const outPixels = tiled.outWidth * tiled.outHeight;
    if (isSingleFullCoverTile(tiled)) {
      const composed = composeTileResults(tiled);
      this.writeResult(composed.rgb, composed.width, composed.height);
      return false;
    }
    const accumulatorBuffer = this.host.pool.acquire(3 * outPixels * 4);
    const weightSumBuffer = this.host.pool.acquire(outPixels * 4);
    try {
      const composed = composeTileResults(
        tiled,
        new Float32Array(accumulatorBuffer),
        new Float32Array(weightSumBuffer),
      );
      this.writeResult(composed.rgb, composed.width, composed.height);
      return false;
    } finally {
      this.host.pool.release(accumulatorBuffer);
      this.host.pool.release(weightSumBuffer);
    }
  }

  public writeRgbaResult(rgba: Uint8Array<ArrayBuffer>, width: number, height: number): void {
    this.cropBarsKey = null;
    this.consecutiveCropSkips = 0;
    this.writeRgbaSubview(rgba, width, height, 0, 0);
  }

  private writeRgbaSubview(rgba: Uint8Array<ArrayBuffer>, width: number, height: number, ox: number, oy: number): void {
    const { bytesPerRow } = planUpload(width, height);
    const tightRowBytes = width * 4;
    const origin = { x: ox, y: oy };
    if (bytesPerRow === tightRowBytes) {
      this.host.device.queue.writeTexture(
        { texture: this.host.outputTexture, origin },
        rgba,
        { bytesPerRow, rowsPerImage: height },
        [width, height, 1],
      );
      return;
    }
    const uploadBuffer = this.host.pool.acquire(bytesPerRow * height);
    try {
      const padded = new Uint8Array(uploadBuffer);
      for (let row = 0; row < height; row += 1) {
        padded.set(rgba.subarray(row * tightRowBytes, (row + 1) * tightRowBytes), row * bytesPerRow);
      }
      this.host.device.queue.writeTexture(
        { texture: this.host.outputTexture, origin },
        padded,
        { bytesPerRow, rowsPerImage: height },
        [width, height, 1],
      );
    } finally {
      this.host.pool.release(uploadBuffer);
    }
  }

  public presentCroppedResult(
    rgba: Uint8Array<ArrayBuffer>,
    width: number,
    height: number,
    crop: ContentRect,
    targetWidth: number,
    targetHeight: number,
  ): void {
    const outW = this.host.outputWidth;
    const outH = this.host.outputHeight;
    const targeted = targetWidth > 0 && targetHeight > 0;
    const rw = targeted ? targetWidth : width;
    const rh = targeted ? targetHeight : height;
    if (width !== rw || height !== rh) {
      throw new Error(`RealESRGAN crop result ${width}x${height} does not match `
        + `its transport target ${rw}x${rh}.`);
    }
    const decision = decideCropPaste(
      crop, this.host.inferenceWidth, this.host.inferenceHeight, outW, outH, rw, rh,
    );
    if (decision.kind === 'skip') {
      this.host.notePresentedDropped();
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
    const key = `${this.host.outputWidth}x${this.host.outputHeight}:${contentRectKey(crop)}`;
    if (this.cropBarsKey === key) return;
    const outW = this.host.outputWidth;
    const outH = this.host.outputHeight;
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
    const { bytesPerRow } = planUpload(width, height);
    const black = new Uint8Array(bytesPerRow * height);
    for (let row = 0; row < height; row += 1) {
      const base = row * bytesPerRow;
      for (let col = 0; col < width; col += 1) black[base + col * 4 + 3] = 255;
    }
    this.host.device.queue.writeTexture(
      { texture: this.host.outputTexture, origin: { x, y } },
      black,
      { bytesPerRow, rowsPerImage: height },
      [width, height, 1],
    );
  }

  public writeCroppedComposedResult(tiled: TiledInferenceResult, crop: ContentRect): boolean {
    if (isSingleFullCoverTile(tiled)) {
      const composed = composeTileResults(tiled);
      const tightRowBytes = composed.width * 4;
      const rgbaBuffer = this.host.pool.acquire(tightRowBytes * composed.height);
      try {
        const rgba = rgbPlanarToPaddedRgba(
          composed.rgb, composed.width, composed.height, tightRowBytes, new Uint8Array(rgbaBuffer),
        );
        this.presentCroppedResult(rgba, composed.width, composed.height, crop, 0, 0);
      } finally {
        this.host.pool.release(rgbaBuffer);
      }
      return false;
    }
    const outPixels = tiled.outWidth * tiled.outHeight;
    const accumulatorBuffer = this.host.pool.acquire(3 * outPixels * 4);
    const weightSumBuffer = this.host.pool.acquire(outPixels * 4);
    try {
      const composed = composeTileResults(
        tiled,
        new Float32Array(accumulatorBuffer),
        new Float32Array(weightSumBuffer),
      );
      const tightRowBytes = composed.width * 4;
      const rgbaBuffer = this.host.pool.acquire(tightRowBytes * composed.height);
      try {
        const rgba = rgbPlanarToPaddedRgba(
          composed.rgb, composed.width, composed.height, tightRowBytes, new Uint8Array(rgbaBuffer),
        );
        this.presentCroppedResult(rgba, composed.width, composed.height, crop, 0, 0);
      } finally {
        this.host.pool.release(rgbaBuffer);
      }
      return false;
    } finally {
      this.host.pool.release(accumulatorBuffer);
      this.host.pool.release(weightSumBuffer);
    }
  }

  public writeResult(planarRgb: Float32Array, width: number, height: number): void {
    this.cropBarsKey = null;
    if (width !== this.host.outputWidth || height !== this.host.outputHeight) {
      this.writeStretchedFallback(planarRgb, width, height);
      return;
    }
    const { bytesPerRow } = planUpload(width, height);
    const uploadBuffer = this.host.pool.acquire(bytesPerRow * height);
    try {
      const padded = rgbPlanarToPaddedRgba(planarRgb, width, height, bytesPerRow, new Uint8Array(uploadBuffer));
      this.host.device.queue.writeTexture(
        { texture: this.host.outputTexture },
        padded,
        { bytesPerRow, rowsPerImage: height },
        [width, height, 1],
      );
    } finally {
      this.host.pool.release(uploadBuffer);
    }
  }

  public writePrimeFrame(planarRgb: Float32Array, width: number, height: number): void {
    this.stretchNearestNeighbor(planarRgb, width, height);
  }

  private writeStretchedFallback(planarRgb: Float32Array, width: number, height: number): void {
    this.stretchNearestNeighbor(planarRgb, width, height);
  }

  private stretchNearestNeighbor(planarRgb: Float32Array, width: number, height: number): void {
    const outW = this.host.outputWidth;
    const outH = this.host.outputHeight;
    const { bytesPerRow } = planUpload(outW, outH);
    const uploadBuffer = this.host.pool.acquire(bytesPerRow * outH);
    try {
      const padded = new Uint8Array(uploadBuffer);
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
          const r = Math.round(Math.min(1, Math.max(0, planarRgb[srcIdx])) * 255);
          const g = Math.round(Math.min(1, Math.max(0, planarRgb[srcIdx + srcPixels])) * 255);
          const b = Math.round(Math.min(1, Math.max(0, planarRgb[srcIdx + 2 * srcPixels])) * 255);
          const o = dstOff + x * 4;
          padded[o] = r; padded[o + 1] = g; padded[o + 2] = b; padded[o + 3] = 255;
        }
      }
      this.host.device.queue.writeTexture(
        { texture: this.host.outputTexture },
        padded,
        { bytesPerRow, rowsPerImage: outH },
        [outW, outH, 1],
      );
    } finally {
      this.host.pool.release(uploadBuffer);
    }
  }

  public destroy(): void {
    try {
      this.composer?.destroy();
    } catch { void 0; }
    this.composer = null;
  }
}
