
import { ensureByteToF32, isLittleEndian, packedRgbaView } from './realesrgan-pixels';
import { log } from '../utils/logger';

export type ReadbackFormat = 'rgba8unorm' | 'rgba16float';

interface ReadbackPlan {
  bytesPerRow: number;
  byteLength: number;
}

const BYTES_PER_PIXEL: Record<ReadbackFormat, number> = {
  rgba8unorm: 4,
  rgba16float: 8,
};

const COPY_BYTES_PER_ROW_ALIGNMENT = 256;

export function planReadback(
  width: number,
  height: number,
  format: ReadbackFormat,
): ReadbackPlan {
  const bytesPerPixel = BYTES_PER_PIXEL[format];
  if (!bytesPerPixel) throw new Error(`Unsupported readback format: ${format}`);
  const tightRowBytes = width * bytesPerPixel;
  const bytesPerRow = Math.ceil(tightRowBytes / COPY_BYTES_PER_ROW_ALIGNMENT)
    * COPY_BYTES_PER_ROW_ALIGNMENT;
  return { bytesPerRow, byteLength: bytesPerRow * height };
}

function decodeFloat16Scalar(bits: number): number {
  const sign = (bits & 0x8000) ? -1 : 1;
  const exponent = (bits & 0x7c00) >> 10;
  const mantissa = bits & 0x03ff;
  if (exponent === 0) {
    return sign * mantissa * 2 ** -24;
  }
  if (exponent === 0x1f) {
    return mantissa === 0 ? sign * Infinity : NaN;
  }
  return sign * (1 + mantissa / 1024) * 2 ** (exponent - 15);
}

interface F16Tables {
  u8: Uint8Array | null;
  qf32: Float32Array | null;
}

const f16Tables: F16Tables = { u8: null, qf32: null };

function ensureF16Tables(): { u8: Uint8Array; qf32: Float32Array } {
  if (!f16Tables.u8 || !f16Tables.qf32) {
    const u8 = new Uint8Array(65536);
    const qf32 = new Float32Array(65536);
    for (let bits = 0; bits < 65536; bits += 1) {
      const value = decodeFloat16Scalar(bits);
      const clamped = Number.isNaN(value) ? 1 : Math.min(1, Math.max(0, value));
      const byte = Math.round(clamped * 255);
      u8[bits] = byte;
      qf32[bits] = byte / 255;
    }
    f16Tables.u8 = u8;
    f16Tables.qf32 = qf32;
  }
  return { u8: f16Tables.u8, qf32: f16Tables.qf32 };
}

function ensureF16ByteTable(): Uint8Array {
  return ensureF16Tables().u8;
}

function ensureF16Qf32Table(): Float32Array {
  return ensureF16Tables().qf32;
}

function uint16ViewOf(padded: Uint8Array): Uint16Array | null {
  try {
    if (!isLittleEndian) return null;
    if (padded.byteOffset % 2 !== 0 || padded.byteLength % 2 !== 0) return null;
    return new Uint16Array(padded.buffer, padded.byteOffset, padded.byteLength / 2);
  } catch {
    return null;
  }
}

export function unpackReadback(
  padded: Uint8Array,
  width: number,
  height: number,
  format: ReadbackFormat,
  out?: Uint8Array<ArrayBuffer>,
): Uint8Array<ArrayBuffer> {
  const { bytesPerRow } = planReadback(width, height, format);
  if (out !== undefined && out.length !== width * height * 4) {
    throw new Error(`unpackReadback: out buffer must hold ${width * height * 4} bytes, got ${out.length}.`);
  }
  if (padded.byteLength < bytesPerRow * height) {
    throw new Error(`unpackReadback: padded buffer holds ${padded.byteLength} bytes; need ${bytesPerRow * height}.`);
  }
  const result = out ?? new Uint8Array(width * height * 4);
  if (format === 'rgba8unorm') {
    const tightRowBytes = width * 4;
    if (bytesPerRow === tightRowBytes) {
      result.set(padded.subarray(0, tightRowBytes * height));
      return result;
    }
    const sourceWords = packedRgbaView(padded);
    const resultWords = packedRgbaView(result, width * height);
    if (sourceWords && resultWords) {
      const rowWords = width;
      const strideWords = bytesPerRow >>> 2;
      let sourceIndex = 0;
      let destinationIndex = 0;
      for (let row = 0; row < height; row += 1) {
        resultWords.set(sourceWords.subarray(sourceIndex, sourceIndex + rowWords), destinationIndex);
        sourceIndex += strideWords;
        destinationIndex += rowWords;
      }
      return result;
    }
    for (let row = 0; row < height; row += 1) {
      const src = row * bytesPerRow;
      const dst = row * tightRowBytes;
      result.set(padded.subarray(src, src + tightRowBytes), dst);
    }
    return result;
  }
  const lut = ensureF16ByteTable();
  const u32 = packedRgbaView(padded);
  if (u32) {
    const strideU32 = bytesPerRow / 4;
    if (strideU32 === width * 2) {
      const pixels = width * height;
      for (let p = 0; p < pixels; p += 1) {
        const w0 = u32[p * 2]!;
        const w1 = u32[p * 2 + 1]!;
        const dstByte = p * 4;
        result[dstByte] = lut[w0 & 0xffff]!;
        result[dstByte + 1] = lut[(w0 >>> 16) & 0xffff]!;
        result[dstByte + 2] = lut[w1 & 0xffff]!;
        result[dstByte + 3] = lut[(w1 >>> 16) & 0xffff]!;
      }
      return result;
    }
    const padWords = strideU32 - width * 2;
    let s = 0;
    let d = 0;
    for (let row = 0; row < height; row += 1) {
      for (let col = 0; col < width; col += 1, s += 2, d += 4) {
        const w0 = u32[s]!;
        const w1 = u32[s + 1]!;
        result[d] = lut[w0 & 0xffff]!;
        result[d + 1] = lut[(w0 >>> 16) & 0xffff]!;
        result[d + 2] = lut[w1 & 0xffff]!;
        result[d + 3] = lut[(w1 >>> 16) & 0xffff]!;
      }
      s += padWords;
    }
    return result;
  }
  const u16 = uint16ViewOf(padded);
  if (u16) {
    const strideU16 = bytesPerRow / 2;
    if (strideU16 === width * 4) {
      const pixels = width * height;
      for (let p = 0; p < pixels; p += 1) {
        const srcU = p * 4;
        const dstByte = p * 4;
        result[dstByte] = lut[u16[srcU]!]!;
        result[dstByte + 1] = lut[u16[srcU + 1]!]!;
        result[dstByte + 2] = lut[u16[srcU + 2]!]!;
        result[dstByte + 3] = lut[u16[srcU + 3]!]!;
      }
      return result;
    }
    const padHalfwords = strideU16 - width * 4;
    let s = 0;
    let d = 0;
    for (let row = 0; row < height; row += 1) {
      for (let col = 0; col < width; col += 1, s += 4, d += 4) {
        result[d] = lut[u16[s]!]!;
        result[d + 1] = lut[u16[s + 1]!]!;
        result[d + 2] = lut[u16[s + 2]!]!;
        result[d + 3] = lut[u16[s + 3]!]!;
      }
      s += padHalfwords;
    }
    return result;
  }
  const view = new DataView(padded.buffer, padded.byteOffset, padded.byteLength);
  for (let row = 0; row < height; row += 1) {
    for (let col = 0; col < width; col += 1) {
      const srcByte = row * bytesPerRow + col * 8;
      const dstByte = (row * width + col) * 4;
      result[dstByte] = lut[view.getUint16(srcByte, true)]!;
      result[dstByte + 1] = lut[view.getUint16(srcByte + 2, true)]!;
      result[dstByte + 2] = lut[view.getUint16(srcByte + 4, true)]!;
      result[dstByte + 3] = lut[view.getUint16(srcByte + 6, true)]!;
    }
  }
  return result;
}

let hostileRangeLogged = false;
function defaultMappedRangeView(buffer: ArrayBuffer, length: number): Uint8Array {
  return new Uint8Array(buffer, 0, length);
}

export function viewMappedRange(
  range: ArrayBuffer,
  expectedLength: number,
  viewOf: (buffer: ArrayBuffer, length: number) => Uint8Array = defaultMappedRangeView,
): Uint8Array {
  let view: Uint8Array;
  try {
    view = viewOf(range, expectedLength);
  } catch {
    if (!hostileRangeLogged) {
      hostileRangeLogged = true;
      log.info('[RealESRGAN] readback range hostile; cloning into compartment');
    }
    view = new Uint8Array(structuredClone(range).slice(0, expectedLength));
  }
  if (view.length !== expectedLength) {
    throw new Error(`mapped range holds ${view.length} bytes; expected ${expectedLength}.`);
  }
  return view;
}

export function copyMappedRange(
  range: ArrayBuffer,
  out: Uint8Array,
  viewOf: (buffer: ArrayBuffer, length: number) => Uint8Array = defaultMappedRangeView,
): void {
  out.set(viewMappedRange(range, out.length, viewOf));
}

interface PlanarRgbReadback {
  data: Float32Array;
  channels: 3;
}

export function unpackReadbackToPlanarRgb(
  padded: Uint8Array,
  width: number,
  height: number,
  format: ReadbackFormat,
  out?: Float32Array,
): PlanarRgbReadback {
  const { bytesPerRow } = planReadback(width, height, format);
  const pixels = width * height;
  if (padded.byteLength < bytesPerRow * height) {
    throw new Error(`unpackReadbackToPlanarRgb: padded buffer holds ${padded.byteLength} bytes; need ${bytesPerRow * height}.`);
  }
  const data = out ?? new Float32Array(3 * pixels);
  if (data.length !== 3 * pixels) {
    throw new Error(`unpackReadbackToPlanarRgb: out buffer must hold ${3 * pixels} floats, got ${data.length}.`);
  }

  if (format === 'rgba8unorm') {
    const byteToF32 = ensureByteToF32();
    const words = packedRgbaView(padded);
    if (words) {
      const strideWords = bytesPerRow / 4;
      if (strideWords === width) {
        for (let p = 0; p < pixels; p += 1) {
          const word = words[p]!;
          data[p] = byteToF32[word & 0xff]!;
          data[pixels + p] = byteToF32[(word >>> 8) & 0xff]!;
          data[2 * pixels + p] = byteToF32[(word >>> 16) & 0xff]!;
        }
        return { data, channels: 3 };
      }
      const padWords = strideWords - width;
      let s = 0;
      let p = 0;
      for (let row = 0; row < height; row += 1) {
        for (let col = 0; col < width; col += 1, s += 1, p += 1) {
          const word = words[s]!;
          data[p] = byteToF32[word & 0xff]!;
          data[pixels + p] = byteToF32[(word >>> 8) & 0xff]!;
          data[2 * pixels + p] = byteToF32[(word >>> 16) & 0xff]!;
        }
        s += padWords;
      }
      return { data, channels: 3 };
    }
    for (let row = 0; row < height; row += 1) {
      const srcBase = row * bytesPerRow;
      const dstBase = row * width;
      for (let col = 0; col < width; col += 1) {
        const o = srcBase + col * 4;
        const p = dstBase + col;
        data[p] = byteToF32[padded[o]!]!;
        data[pixels + p] = byteToF32[padded[o + 1]!]!;
        data[2 * pixels + p] = byteToF32[padded[o + 2]!]!;
      }
    }
    return { data, channels: 3 };
  }

  const qlut = ensureF16Qf32Table();
  const u32f = packedRgbaView(padded);
  if (u32f) {
    const strideU32 = bytesPerRow / 4;
    if (strideU32 === width * 2) {
      for (let p = 0; p < pixels; p += 1) {
        const w0 = u32f[p * 2]!;
        const w1 = u32f[p * 2 + 1]!;
        data[p] = qlut[w0 & 0xffff]!;
        data[pixels + p] = qlut[(w0 >>> 16) & 0xffff]!;
        data[2 * pixels + p] = qlut[w1 & 0xffff]!;
      }
      return { data, channels: 3 };
    }
    const padWords = strideU32 - width * 2;
    let s = 0;
    let p = 0;
    for (let row = 0; row < height; row += 1) {
      for (let col = 0; col < width; col += 1, s += 2, p += 1) {
        const w0 = u32f[s]!;
        const w1 = u32f[s + 1]!;
        data[p] = qlut[w0 & 0xffff]!;
        data[pixels + p] = qlut[(w0 >>> 16) & 0xffff]!;
        data[2 * pixels + p] = qlut[w1 & 0xffff]!;
      }
      s += padWords;
    }
    return { data, channels: 3 };
  }
  const u16 = uint16ViewOf(padded);
  if (u16) {
    const strideU16 = bytesPerRow / 2;
    if (strideU16 === width * 4) {
      for (let p = 0; p < pixels; p += 1) {
        const srcU = p * 4;
        data[p] = qlut[u16[srcU]!]!;
        data[pixels + p] = qlut[u16[srcU + 1]!]!;
        data[2 * pixels + p] = qlut[u16[srcU + 2]!]!;
      }
      return { data, channels: 3 };
    }
    const padHalfwords = strideU16 - width * 4;
    let s = 0;
    let p = 0;
    for (let row = 0; row < height; row += 1) {
      for (let col = 0; col < width; col += 1, s += 4, p += 1) {
        data[p] = qlut[u16[s]!]!;
        data[pixels + p] = qlut[u16[s + 1]!]!;
        data[2 * pixels + p] = qlut[u16[s + 2]!]!;
      }
      s += padHalfwords;
    }
    return { data, channels: 3 };
  }

  const view = new DataView(padded.buffer, padded.byteOffset, padded.byteLength);
  for (let row = 0; row < height; row += 1) {
    const srcBase = row * bytesPerRow;
    const dstBase = row * width;
    for (let col = 0; col < width; col += 1) {
      const o = srcBase + col * 8;
      const p = dstBase + col;
      data[p] = qlut[view.getUint16(o, true)]!;
      data[pixels + p] = qlut[view.getUint16(o + 2, true)]!;
      data[2 * pixels + p] = qlut[view.getUint16(o + 4, true)]!;
    }
  }
  return { data, channels: 3 };
}
