import { adaptiveRealEsrganTiling, featherWindowForOverlap, planRealEsrganTiles } from './realesrgan-tile-geometry.js';
import { ensureByteToF32, packedRgbaView } from './realesrgan-pixels.js';

export interface PlanarRgb {
  data: Float32Array;
  channels: 3;
}

export function rgbaToPlanarRgb(rgba: Uint8Array, width: number, height: number): PlanarRgb {
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    throw new Error(`rgbaToPlanarRgb: invalid dimensions ${width}x${height}.`);
  }
  if (rgba.length < width * height * 4) {
    throw new Error(`rgbaToPlanarRgb: expected at least ${width * height * 4} bytes, got ${rgba.length}.`);
  }
  const pixels = width * height;
  const data = new Float32Array(3 * pixels);
  const r = data.subarray(0, pixels);
  const g = data.subarray(pixels, 2 * pixels);
  const b = data.subarray(2 * pixels, 3 * pixels);
  const lut = ensureByteToF32();
  const words = packedRgbaView(rgba, pixels);
  if (words) {
    for (let i = 0; i < pixels; i += 1) {
      const word = words[i]!;
      r[i] = lut[word & 0xff]!;
      g[i] = lut[(word >>> 8) & 0xff]!;
      b[i] = lut[(word >>> 16) & 0xff]!;
    }
    return { data, channels: 3 };
  }
  for (let i = 0; i < pixels; i += 1) {
    const o = i * 4;
    r[i] = lut[rgba[o]!]!;
    g[i] = lut[rgba[o + 1]!]!;
    b[i] = lut[rgba[o + 2]!]!;
  }
  return { data, channels: 3 };
}

function packPlanarRgba(
  planar: Float32Array,
  width: number,
  height: number,
  bytesPerRow: number,
  result: Uint8Array<ArrayBuffer>,
): Uint8Array<ArrayBuffer> {
  const pixels = width * height;
  const r = planar.subarray(0, pixels);
  const g = planar.subarray(pixels, 2 * pixels);
  const b = planar.subarray(2 * pixels, 3 * pixels);
  const words = packedRgbaView(result, (bytesPerRow * height) / 4);
  if (words) {
    const rowWords = bytesPerRow / 4;
    for (let row = 0; row < height; row += 1) {
      const pixelBase = row * width;
      const wordBase = row * rowWords;
      for (let col = 0; col < width; col += 1) {
        const p = pixelBase + col;
        const vr = r[p]!;
        const vg = g[p]!;
        const vb = b[p]!;
        words[wordBase + col] = ((((vr <= 0 ? 0 : vr >= 1 ? 1 : vr) * 255 + 0.5) | 0)
          | ((((vg <= 0 ? 0 : vg >= 1 ? 1 : vg) * 255 + 0.5) | 0) << 8)
          | ((((vb <= 0 ? 0 : vb >= 1 ? 1 : vb) * 255 + 0.5) | 0) << 16)
          | 0xff000000) >>> 0;
      }
    }
    return result;
  }
  for (let row = 0; row < height; row += 1) {
    const rowBase = row * bytesPerRow;
    const pixelBase = row * width;
    for (let col = 0; col < width; col += 1) {
      const p = pixelBase + col;
      const o = rowBase + col * 4;
      const vr = r[p]!;
      const vg = g[p]!;
      const vb = b[p]!;
      result[o] = ((vr <= 0 ? 0 : vr >= 1 ? 1 : vr) * 255 + 0.5) | 0;
      result[o + 1] = ((vg <= 0 ? 0 : vg >= 1 ? 1 : vg) * 255 + 0.5) | 0;
      result[o + 2] = ((vb <= 0 ? 0 : vb >= 1 ? 1 : vb) * 255 + 0.5) | 0;
      result[o + 3] = 255;
    }
  }
  return result;
}

export function rgbPlanarToRgba(planar: Float32Array, width: number, height: number): Uint8Array<ArrayBuffer> {
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    throw new Error(`rgbPlanarToRgba: invalid dimensions ${width}x${height}.`);
  }
  if (planar.length < 3 * width * height) {
    throw new Error(`rgbPlanarToRgba: expected at least ${3 * width * height} floats, got ${planar.length}.`);
  }
  return packPlanarRgba(planar, width, height, width * 4, new Uint8Array(4 * width * height));
}

export function rgbPlanarToPaddedRgba(
  planar: Float32Array,
  width: number,
  height: number,
  bytesPerRow: number,
  out?: Uint8Array<ArrayBuffer>,
): Uint8Array<ArrayBuffer> {
  const expected = bytesPerRow * height;
  const result = out ?? new Uint8Array(expected);
  if (result.length !== expected) {
    throw new Error(`rgbPlanarToPaddedRgba: out buffer must hold ${expected} bytes, got ${result.length}.`);
  }
  return packPlanarRgba(planar, width, height, bytesPerRow, result);
}

export type TileInference = (
  tileRgb: Float32Array,
  tileWidth: number,
  tileHeight: number,
) => Promise<Float32Array>;

export interface ComposeOptions {
  inputRgb: Float32Array;
  width: number;
  height: number;
  maxTileSize: number;
  overlap: number;
  singleTileMaxHeight: number;
  infer: TileInference;
  accumulator?: Float32Array;
  weightSum?: Float32Array;
}

export interface ComposedResult {
  rgb: Float32Array;
  width: number;
  height: number;
}

export function extractTileRgb(
  inputRgb: Float32Array,
  sourceWidth: number,
  sourceHeight: number,
  x: number,
  y: number,
  tileWidth: number,
  tileHeight: number,
): Float32Array {
  const tilePixels = tileWidth * tileHeight;
  const out = new Float32Array(3 * tilePixels);
  const sourcePixels = sourceWidth * sourceHeight;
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

const featherRampCache = new Map<number, Float32Array>();

export function featherRamp(length: number, featherWindow: number): Float32Array {
  const key = length * 4096 + featherWindow;
  const hit = featherRampCache.get(key);
  if (hit) return hit;
  const ramp = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    ramp[i] = Math.min(Math.min(i, length - 1 - i) + 1, featherWindow);
  }
  if (featherRampCache.size >= 64) featherRampCache.clear();
  featherRampCache.set(key, ramp);
  return ramp;
}

export interface InferredTile {
  x: number;
  y: number;
  width: number;
  height: number;
  rgb: Float32Array;
}

export interface TiledInferenceResult {
  tiles: InferredTile[];
  featherWindow: number;
  outWidth: number;
  outHeight: number;
}

export async function inferTiledResults(options: ComposeOptions): Promise<TiledInferenceResult> {
  const { inputRgb, width, height, infer } = options;
  const geometry = adaptiveRealEsrganTiling(width, height, {
    maxTileSize: options.maxTileSize,
    overlap: options.overlap,
    singleTileMaxHeight: options.singleTileMaxHeight,
  });
  const plan = planRealEsrganTiles(width, height, geometry);
  const featherWindow = featherWindowForOverlap(geometry.overlap);
  const tiles: InferredTile[] = [];
  for (const tile of plan.tiles) {
    const tileRgb = extractTileRgb(inputRgb, width, height, tile.x, tile.y, tile.width, tile.height);
    const rgb = await infer(tileRgb, tile.width, tile.height);
    tiles.push({ x: tile.x, y: tile.y, width: tile.width, height: tile.height, rgb });
  }
  return { tiles, featherWindow, outWidth: width * 4, outHeight: height * 4 };
}

export function isSingleFullCoverTile(tiled: TiledInferenceResult): boolean {
  if (tiled.tiles.length !== 1) return false;
  const tile = tiled.tiles[0]!;
  return tile.x === 0 && tile.y === 0
    && tile.width * 4 === tiled.outWidth && tile.height * 4 === tiled.outHeight
    && tile.rgb.length === 3 * tiled.outWidth * tiled.outHeight;
}

export function composeTileResults(
  tiled: TiledInferenceResult,
  accumulator?: Float32Array,
  weightSum?: Float32Array,
): ComposedResult {
  const outWidth = tiled.outWidth;
  const outHeight = tiled.outHeight;
  const outPixels = outWidth * outHeight;
  if (isSingleFullCoverTile(tiled)) {
    return { rgb: tiled.tiles[0]!.rgb, width: outWidth, height: outHeight };
  }
  const acc = accumulator ?? new Float32Array(3 * outPixels);
  if (acc.length !== 3 * outPixels) {
    throw new Error(`composeTileResults: accumulator must hold ${3 * outPixels} floats, got ${acc.length}.`);
  }
  const weights = weightSum ?? new Float32Array(outPixels);
  if (weights.length !== outPixels) {
    throw new Error(`composeTileResults: weightSum must hold ${outPixels} floats, got ${weights.length}.`);
  }
  acc.fill(0);
  weights.fill(0);
  const featherWindow = tiled.featherWindow;

  const rDst = acc.subarray(0, outPixels);
  const gDst = acc.subarray(outPixels, 2 * outPixels);
  const bDst = acc.subarray(2 * outPixels, 3 * outPixels);

  for (const tile of tiled.tiles) {
    const upW = tile.width * 4;
    const upH = tile.height * 4;
    const baseX = tile.x * 4;
    const baseY = tile.y * 4;

    const fx = featherRamp(upW, featherWindow);
    const fy = featherRamp(upH, featherWindow);

    const tilePixels = upW * upH;
    const rSrc = tile.rgb.subarray(0, tilePixels);
    const gSrc = tile.rgb.subarray(tilePixels, 2 * tilePixels);
    const bSrc = tile.rgb.subarray(2 * tilePixels, 3 * tilePixels);

    for (let row = 0; row < upH; row += 1) {
      const wy = fy[row];
      const srcRow = row * upW;
      const outRowBase = (baseY + row) * outWidth + baseX;
      for (let col = 0; col < upW; col += 1) {
        const weight = Math.min(fx[col], wy);
        const srcIndex = srcRow + col;
        const outIndex = outRowBase + col;
        rDst[outIndex] += rSrc[srcIndex] * weight;
        gDst[outIndex] += gSrc[srcIndex] * weight;
        bDst[outIndex] += bSrc[srcIndex] * weight;
        weights[outIndex] += weight;
      }
    }
  }

  for (let i = 0; i < outPixels; i += 1) {
    const w = weights[i] || 1;
    acc[i] /= w;
    acc[outPixels + i] /= w;
    acc[2 * outPixels + i] /= w;
  }

  return { rgb: acc, width: outWidth, height: outHeight };
}

