import { decideCropPaste } from '../shared/realesrgan-frame-decision';
import type { ContentRect } from '../shared/realesrgan-letterbox';
import { isLittleEndian } from '../shared/realesrgan-pixels';
import type { RealEsrganFramePatch } from './realesrgan-runner';
import type { PipelineGpuDevice } from './pipeline-types';
import { FATAL_INFERENCE_FAILURES } from './realesrgan-pipeline-helpers';
import type { RealEsrganBufferPool } from '../shared/realesrgan-buffer-pool';

export class RealEsrganPipelineOutput {
  private readonly device: PipelineGpuDevice;
  private readonly outputTexture: GPUTexture;
  private readonly outputWidth: number;
  private readonly outputHeight: number;
  private readonly inferenceWidth: number;
  private readonly inferenceHeight: number;
  private readonly pool: RealEsrganBufferPool;
  private readonly notePresentedDropped: () => void;
  private cropBarsCrop: ContentRect | null = null;
  private consecutiveCropSkips = 0;
  private blackBuffer: Uint32Array | null = null;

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
  }

  public writeRgbaResult(rgba: Uint8Array<ArrayBuffer>, width: number, height: number): void {
    this.cropBarsCrop = null;
    this.consecutiveCropSkips = 0;
    this.writeRgbaSubview(rgba, width, height, 0, 0);
  }

  public writeRgbaPatch(patch: RealEsrganFramePatch, ox = 0, oy = 0): void {
    this.writeRgbaSubview(patch.data, patch.width, patch.height, ox + patch.x, oy + patch.y);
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
    patch?: RealEsrganFramePatch,
  ): boolean {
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
      return false;
    }
    this.consecutiveCropSkips = 0;
    const { ox, oy } = decision.paste;
    if (patch) this.writeRgbaPatch(patch, ox, oy);
    else this.writeRgbaSubview(rgba, width, height, ox, oy);
    this.ensureCropBarsFilled(crop, ox, oy, rw, rh);
    return true;
  }

  private ensureCropBarsFilled(crop: ContentRect, ox: number, oy: number, rw: number, rh: number): void {
    const cached = this.cropBarsCrop;
    if (cached && cached.x === crop.x && cached.y === crop.y
      && cached.width === crop.width && cached.height === crop.height) return;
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
    this.cropBarsCrop = { ...crop };
  }

  private writeBlackRect(x: number, y: number, width: number, height: number): void {
    const bytesPerRow = width * 4;
    const words = width * height;
    if (!this.blackBuffer || this.blackBuffer.length < words) {
      this.blackBuffer = new Uint32Array(words);
    }
    const black = this.blackBuffer.subarray(0, words);
    const bytes = new Uint8Array(black.buffer, black.byteOffset, words * 4);
    if (isLittleEndian) {
      black.fill(0xff000000);
    } else {
      for (let p = 0; p < words; p += 1) bytes[p * 4 + 3] = 255;
    }
    this.device.queue.writeTexture(
      { texture: this.outputTexture, origin: { x, y } },
      bytes,
      { bytesPerRow, rowsPerImage: height },
      [width, height, 1],
    );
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
}
