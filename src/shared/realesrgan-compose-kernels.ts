import { ensureByteToF32, packedRgbaView, packRgbaWord } from './realesrgan-pixels';
import type { GeometryTile } from './realesrgan-tile-geometry';

export type ComposedGeometryTile = GeometryTile & { rgb: Float32Array };

export const composeKernelsBegin = 'compose-kernels-begin';
export function extractTilePlanar(
  inputRgb: Float32Array,
  sourceWidth: number,
  sourceHeight: number,
  x: number,
  y: number,
  tileWidth: number,
  tileHeight: number,
  outBuffer?: Float32Array,
): Float32Array {
  const sourcePixels = sourceWidth * sourceHeight;
  const tilePixels = tileWidth * tileHeight;
  const out = outBuffer ?? new Float32Array(3 * tilePixels);
  if (out.length !== 3 * tilePixels) {
    throw new Error(`extractTilePlanar: out buffer must hold ${3 * tilePixels} floats, got ${out.length}.`);
  }
  for (let c = 0; c < 3; c += 1) {
    const srcPlane = inputRgb.subarray(c * sourcePixels, (c + 1) * sourcePixels);
    const dstPlane = out.subarray(c * tilePixels, (c + 1) * tilePixels);
    for (let row = 0; row < tileHeight; row += 1) {
      const srcOffset = (y + row) * sourceWidth + x;
      dstPlane.set(srcPlane.subarray(srcOffset, srcOffset + tileWidth), row * tileWidth);
    }
  }
  return out;
}

export function stackTilesToBatch(
  inputRgb: Float32Array,
  sourceWidth: number,
  sourceHeight: number,
  tiles: ReadonlyArray<GeometryTile>,
  outBuffer?: Float32Array,
): Float32Array {
  if (!tiles.length) throw new Error('Cannot batch an empty tile list.');
  if (!(inputRgb instanceof Float32Array) || inputRgb.length !== 3 * sourceWidth * sourceHeight) {
    throw new Error('Invalid planar input for tile batching.');
  }
  const tile = tiles[0]!;
  const tilePixels = tile.width * tile.height;
  const batch = outBuffer ?? new Float32Array(tiles.length * 3 * tilePixels);
  if (batch.length !== tiles.length * 3 * tilePixels) {
    throw new Error(`stackTilesToBatch: out buffer must hold ${tiles.length * 3 * tilePixels} floats, got ${batch.length}.`);
  }
  const sourcePixels = sourceWidth * sourceHeight;
  for (let b = 0; b < tiles.length; b += 1) {
    const t = tiles[b]!;
    const base = b * 3 * tilePixels;
    for (let c = 0; c < 3; c += 1) {
      const srcPlaneOffset = c * sourcePixels;
      const dstPlaneOffset = base + c * tilePixels;
      for (let row = 0; row < tile.height; row += 1) {
        const srcOffset = srcPlaneOffset + (t.y + row) * sourceWidth + t.x;
        batch.set(inputRgb.subarray(srcOffset, srcOffset + tile.width), dstPlaneOffset + row * tile.width);
      }
    }
  }
  return batch;
}

export function unpackRgbaToTileBatch(
  rgba: Uint8Array,
  sourceWidth: number,
  sourceHeight: number,
  tiles: ReadonlyArray<GeometryTile>,
  outBuffer?: Float32Array,
): Float32Array {
  if (!tiles.length) throw new Error('Cannot batch an empty tile list.');
  if (!(rgba instanceof Uint8Array) || rgba.length !== 4 * sourceWidth * sourceHeight) {
    throw new Error('Invalid RGBA input for tile batching.');
  }
  const tile = tiles[0]!;
  const tilePixels = tile.width * tile.height;
  const batch = outBuffer ?? new Float32Array(tiles.length * 3 * tilePixels);
  if (batch.length !== tiles.length * 3 * tilePixels) {
    throw new Error(`unpackRgbaToTileBatch: out buffer must hold ${tiles.length * 3 * tilePixels} floats, got ${batch.length}.`);
  }
  const lut = ensureByteToF32();
  for (let b = 0; b < tiles.length; b += 1) {
    const t = tiles[b]!;
    const base = b * 3 * tilePixels;
    for (let row = 0; row < tile.height; row += 1) {
      const srcRow = ((t.y + row) * sourceWidth + t.x) * 4;
      const dstRow = row * tile.width;
      for (let col = 0; col < tile.width; col += 1) {
        const src = srcRow + col * 4;
        const dst = dstRow + col;
        batch[base + dst] = lut[rgba[src]!]!;
        batch[base + tilePixels + dst] = lut[rgba[src + 1]!]!;
        batch[base + 2 * tilePixels + dst] = lut[rgba[src + 2]!]!;
      }
    }
  }
  return batch;
}

export function extractTileRgba(
  rgba: Uint8Array,
  sourceWidth: number,
  x: number,
  y: number,
  tileWidth: number,
  tileHeight: number,
  outBuffer?: Float32Array,
): Float32Array {
  const tilePixels = tileWidth * tileHeight;
  const out = outBuffer ?? new Float32Array(3 * tilePixels);
  if (out.length !== 3 * tilePixels) {
    throw new Error(`extractTileRgba: out buffer must hold ${3 * tilePixels} floats, got ${out.length}.`);
  }
  const lut = ensureByteToF32();
  for (let row = 0; row < tileHeight; row += 1) {
    const srcRow = ((y + row) * sourceWidth + x) * 4;
    const dstRow = row * tileWidth;
    for (let col = 0; col < tileWidth; col += 1) {
      const src = srcRow + col * 4;
      const dst = dstRow + col;
      out[dst] = lut[rgba[src]!]!;
      out[tilePixels + dst] = lut[rgba[src + 1]!]!;
      out[2 * tilePixels + dst] = lut[rgba[src + 2]!]!;
    }
  }
  return out;
}

export function composeTilesToRgba8(
  tiles: ReadonlyArray<ComposedGeometryTile>,
  outWidth: number,
  outHeight: number,
  featherWindow: number,
): Uint8Array {
  const outPixels = outWidth * outHeight;
  const acc = new Float32Array(3 * outPixels);
  const weights = new Float32Array(outPixels);
  const rgba = new Uint8Array(4 * outPixels);
  const ramp = (length: number): Float32Array => cachedFeatherRamp(length, featherWindow);
  for (const tile of tiles) {
    const upW = tile.width * 4;
    const upH = tile.height * 4;
    const baseX = tile.x * 4;
    const baseY = tile.y * 4;
    const fx = ramp(upW);
    const fy = ramp(upH);
    const tilePixels = upW * upH;
    const rgb = tile.rgb;
    for (let row = 0; row < upH; row += 1) {
      const wy = fy[row]!;
      const srcRow = row * upW;
      const outRowBase = (baseY + row) * outWidth + baseX;
      for (let col = 0; col < upW; col += 1) {
        const weight = Math.min(fx[col]!, wy);
        const srcIndex = srcRow + col;
        const outIndex = outRowBase + col;
        acc[outIndex] = acc[outIndex]! + rgb[srcIndex]! * weight;
        acc[outPixels + outIndex] = acc[outPixels + outIndex]! + rgb[tilePixels + srcIndex]! * weight;
        acc[2 * outPixels + outIndex] = acc[2 * outPixels + outIndex]! + rgb[2 * tilePixels + srcIndex]! * weight;
        weights[outIndex] = weights[outIndex]! + weight;
      }
    }
  }
  const words = packedRgbaView(rgba, outPixels);
  if (words) {
    for (let i = 0; i < outPixels; i += 1) {
      const w = weights[i] || 1;
      const vr = acc[i]! / w;
      const vg = acc[outPixels + i]! / w;
      const vb = acc[2 * outPixels + i]! / w;
      words[i] = packRgbaWord(
        ((vr <= 0 ? 0 : vr >= 1 ? 1 : vr) * 255 + 0.5) | 0,
        ((vg <= 0 ? 0 : vg >= 1 ? 1 : vg) * 255 + 0.5) | 0,
        ((vb <= 0 ? 0 : vb >= 1 ? 1 : vb) * 255 + 0.5) | 0,
      );
    }
    return rgba;
  }
  for (let i = 0; i < outPixels; i += 1) {
    const w = weights[i] || 1;
    const vr = acc[i]! / w;
    const vg = acc[outPixels + i]! / w;
    const vb = acc[2 * outPixels + i]! / w;
    rgba[i * 4] = ((vr <= 0 ? 0 : vr >= 1 ? 1 : vr) * 255 + 0.5) | 0;
    rgba[i * 4 + 1] = ((vg <= 0 ? 0 : vg >= 1 ? 1 : vg) * 255 + 0.5) | 0;
    rgba[i * 4 + 2] = ((vb <= 0 ? 0 : vb >= 1 ? 1 : vb) * 255 + 0.5) | 0;
    rgba[i * 4 + 3] = 255;
  }
  return rgba;
}

const featherRampCache = new Map<number, Float32Array>();
export function cachedFeatherRamp(length: number, featherWindow: number): Float32Array {
  const key = length * 4096 + featherWindow;
  const hit = featherRampCache.get(key);
  if (hit) return hit;
  const r = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    r[i] = Math.min(Math.min(i, length - 1 - i) + 1, featherWindow);
  }
  if (featherRampCache.size >= 64) featherRampCache.clear();
  featherRampCache.set(key, r);
  return r;
}

export function splitBatchedOutput(
  batched: Float32Array,
  tiles: ReadonlyArray<GeometryTile>,
): ComposedGeometryTile[] {
  const upPixels = (tiles[0]!.width * 4) * (tiles[0]!.height * 4);
  return tiles.map((tile, b) => ({
    ...tile,
    rgb: batched.subarray(b * 3 * upPixels, (b + 1) * 3 * upPixels),
  }));
}

export function composeSingleTileToRgba8(rgb: Float32Array, width: number, height: number): Uint8Array {
  const pixels = width * height;
  if (!(rgb instanceof Float32Array) || rgb.length !== 3 * pixels) {
    throw new Error(`Invalid single-tile planar input: expected ${3 * pixels} floats.`);
  }
  const rgba = new Uint8Array(4 * pixels);
  const words = packedRgbaView(rgba, pixels);
  if (words) {
    for (let i = 0; i < pixels; i += 1) {
      const vr = rgb[i]!;
      const vg = rgb[i + pixels]!;
      const vb = rgb[i + 2 * pixels]!;
      words[i] = packRgbaWord(
        ((vr <= 0 ? 0 : vr >= 1 ? 1 : vr) * 255 + 0.5) | 0,
        ((vg <= 0 ? 0 : vg >= 1 ? 1 : vg) * 255 + 0.5) | 0,
        ((vb <= 0 ? 0 : vb >= 1 ? 1 : vb) * 255 + 0.5) | 0,
      );
    }
    return rgba;
  }
  for (let i = 0; i < pixels; i += 1) {
    const vr = rgb[i]!;
    const vg = rgb[i + pixels]!;
    const vb = rgb[i + 2 * pixels]!;
    rgba[i * 4] = ((vr <= 0 ? 0 : vr >= 1 ? 1 : vr) * 255 + 0.5) | 0;
    rgba[i * 4 + 1] = ((vg <= 0 ? 0 : vg >= 1 ? 1 : vg) * 255 + 0.5) | 0;
    rgba[i * 4 + 2] = ((vb <= 0 ? 0 : vb >= 1 ? 1 : vb) * 255 + 0.5) | 0;
    rgba[i * 4 + 3] = 255;
  }
  return rgba;
}

export function downscaleRgba8Box(
  rgba: Uint8Array,
  srcWidth: number,
  srcHeight: number,
  dstWidth: number,
  dstHeight: number,
): Uint8Array {
  const out = new Uint8Array(dstWidth * dstHeight * 4);
  const isPow2 = (v: number): boolean => v > 0 && (v & (v - 1)) === 0;
  if (srcWidth % dstWidth === 0 && srcHeight % dstHeight === 0
      && isPow2(srcWidth / dstWidth) && isPow2(srcHeight / dstHeight)) {
    const fx = srcWidth / dstWidth;
    const fy = srcHeight / dstHeight;
    const area = fx * fy;
    const half = area / 2;
    for (let dy = 0; dy < dstHeight; dy += 1) {
      const rowBase = dy * fy * srcWidth;
      for (let dx = 0; dx < dstWidth; dx += 1) {
        let r = 0;
        let g = 0;
        let b = 0;
        let srcOffset = (rowBase + dx * fx) * 4;
        for (let sy = 0; sy < fy; sy += 1, srcOffset += srcWidth * 4) {
          let o = srcOffset;
          for (let sx = 0; sx < fx; sx += 1, o += 4) {
            r += rgba[o]!;
            g += rgba[o + 1]!;
            b += rgba[o + 2]!;
          }
        }
        const dstOffset = (dy * dstWidth + dx) * 4;
        out[dstOffset] = (r + half) / area | 0;
        out[dstOffset + 1] = (g + half) / area | 0;
        out[dstOffset + 2] = (b + half) / area | 0;
        out[dstOffset + 3] = 255;
      }
    }
    return out;
  }
  const colStarts = new Float64Array(dstWidth);
  const colEnds = new Float64Array(dstWidth);
  const colFirst = new Int32Array(dstWidth);
  for (let dx = 0; dx < dstWidth; dx += 1) {
    const xStart = (dx * srcWidth) / dstWidth;
    colStarts[dx] = xStart;
    colEnds[dx] = ((dx + 1) * srcWidth) / dstWidth;
    colFirst[dx] = xStart | 0;
  }
  for (let dy = 0; dy < dstHeight; dy += 1) {
    const yStart = (dy * srcHeight) / dstHeight;
    const yEnd = ((dy + 1) * srcHeight) / dstHeight;
    for (let dx = 0; dx < dstWidth; dx += 1) {
      const xStart = colStarts[dx]!;
      const xEnd = colEnds[dx]!;
      let r = 0;
      let g = 0;
      let b = 0;
      let area = 0;
      for (let sy = Math.floor(yStart); sy < yEnd && sy < srcHeight; sy += 1) {
        const yOverlap = Math.min(sy + 1, yEnd) - Math.max(sy, yStart);
        const rowOffset = sy * srcWidth;
        for (let sx = colFirst[dx]!; sx < xEnd && sx < srcWidth; sx += 1) {
          const xOverlap = Math.min(sx + 1, xEnd) - Math.max(sx, xStart);
          const weight = xOverlap * yOverlap;
          const srcOffset = (rowOffset + sx) * 4;
          r += rgba[srcOffset]! * weight;
          g += rgba[srcOffset + 1]! * weight;
          b += rgba[srcOffset + 2]! * weight;
          area += weight;
        }
      }
      const dstOffset = (dy * dstWidth + dx) * 4;
      out[dstOffset] = Math.round(r / area);
      out[dstOffset + 1] = Math.round(g / area);
      out[dstOffset + 2] = Math.round(b / area);
      out[dstOffset + 3] = 255;
    }
  }
  return out;
}
export const composeKernelsEnd = 'compose-kernels-end';
