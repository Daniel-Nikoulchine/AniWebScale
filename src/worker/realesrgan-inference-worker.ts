

import type { InferenceSession, Tensor } from 'onnxruntime-web';
import type { ComposedGeometryTile } from '../shared/realesrgan-compose-kernels';
import type { GeometryTile } from '../shared/realesrgan-tile-geometry';
import type { WorkerInferMessage, WorkerInitMessage } from '../shared/realesrgan-worker-protocol';

export function rewriteF16Bitcast(code: string): string {
  if (typeof code !== 'string' || code.indexOf('bitcast<vec2<f16>>') === -1) return code;
  return code.replace(
    /bitcast<vec2<f16>>\(([^)]+)\)\[(\d)\]/g,
    (_match, expr, idx) => `f16(unpack2x16float(${expr})[${idx}])`,
  );
}

function installF16RewriteHook(gpu: GPU | undefined = typeof navigator === 'undefined' ? undefined : navigator.gpu) {
  if (!gpu) return;
  const origRequestAdapter = gpu.requestAdapter.bind(gpu);
  gpu.requestAdapter = async (...args: Parameters<GPU['requestAdapter']>) => {
    const adapter = await origRequestAdapter(...args);
    if (!adapter) return adapter;
    const origRequestDevice = adapter.requestDevice.bind(adapter);
    adapter.requestDevice = async (...deviceArgs: Parameters<GPUAdapter['requestDevice']>) => {
      const device = await origRequestDevice(...deviceArgs);
      const origCreateShaderModule = device.createShaderModule.bind(device);
      device.createShaderModule = descriptor => {
        const patched = { ...descriptor, code: rewriteF16Bitcast(descriptor.code) };
        return origCreateShaderModule(patched);
      };
      return device;
    };
    return adapter;
  };
}

installF16RewriteHook();

export const generatedTileGeometryBegin = 'generated-tile-geometry-begin';
export function tileAxis(size: number, maxTile: number, overlap: number): number[] {
  if (size <= maxTile) return [0];
  const stride = maxTile - overlap;
  const positions: number[] = [];
  let position = 0;
  while (position + maxTile < size) {
    positions.push(position);
    position += stride;
  }
  positions.push(size - maxTile);
  return positions;
}

export function defaultSingleTileMaxHeight(width: number, height: number, maxTileSize: number): number {
  if (maxTileSize >= 512 && width * height <= 1024 * 576) return 576;
  return Math.min(576, maxTileSize);
}

export function defaultOverlapFor(maxTileSize: number): number {
  return Math.min(24, Math.floor(maxTileSize / 16));
}

export function featherWindowForOverlap(overlap: number): number {
  return Math.max(1, overlap * 2);
}

export function planUniformTiles(
  width: number,
  height: number,
  maxTileSize: number,
  overlap: number,
  singleTileMaxHeight: number,
): GeometryTile[] {
  if (!Number.isInteger(width) || width <= 0) {
    throw new Error(`Invalid source width: ${width}`);
  }
  if (!Number.isInteger(height) || height <= 0) {
    throw new Error(`Invalid source height: ${height}`);
  }
  if (!Number.isInteger(maxTileSize) || maxTileSize <= 0) {
    throw new Error(`Invalid maxTileSize: ${maxTileSize}`);
  }
  if (!Number.isInteger(overlap) || overlap < 0 || overlap >= maxTileSize) {
    throw new Error(`Invalid overlap: ${overlap} for maxTileSize ${maxTileSize}`);
  }
  if (!Number.isInteger(singleTileMaxHeight) || singleTileMaxHeight <= 0) {
    throw new Error(`Invalid singleTileMaxHeight: ${singleTileMaxHeight}`);
  }
  if (height <= singleTileMaxHeight) {
    return [{ x: 0, y: 0, width, height }];
  }
  const positions = (size: number): number[] => tileAxis(size, maxTileSize, overlap);
  const tiles: GeometryTile[] = [];
  for (const y of positions(height)) {
    for (const x of positions(width)) {
      tiles.push({
        x,
        y,
        width: Math.min(maxTileSize, width - x),
        height: Math.min(maxTileSize, height - y),
      });
    }
  }
  return tiles;
}

interface WorkerFrameGeometry {
  maxTileSize: number;
  overlap: number;
  singleTileMaxHeight: number;
  tiles: GeometryTile[];
  featherWindow: number;
}

export function planWorkerFrame(width: number, height: number): WorkerFrameGeometry {
  const maxTileSize = width * height >= 1920 * 1080 ? 384 : 512;
  const overlap = defaultOverlapFor(maxTileSize);
  const singleTileMaxHeight = defaultSingleTileMaxHeight(width, height, maxTileSize);
  return {
    maxTileSize,
    overlap,
    singleTileMaxHeight,
    tiles: planUniformTiles(width, height, maxTileSize, overlap, singleTileMaxHeight),
    featherWindow: featherWindowForOverlap(overlap),
  };
}
export const generatedTileGeometryEnd = 'generated-tile-geometry-end';

export const generatedOrtShapePinningBegin = 'generated-ort-shape-pinning-begin';

type FreeDimensionOverrides = {
  batch_size: number;
  height: number;
  width: number;
  out_batch_size: number;
  out_height: number;
  out_width: number;
  readonly [dimensionName: string]: number;
};

interface OrtShapeSpec {
  batchSize: number;
  height: number;
  width: number;
  outHeight: number;
  outWidth: number;
}

export function buildFreeDimensionOverrides(options: OrtShapeSpec): FreeDimensionOverrides {
  return {
    batch_size: options.batchSize,
    height: options.height,
    width: options.width,
    out_batch_size: options.batchSize,
    out_height: options.outHeight,
    out_width: options.outWidth,
  };
}
export const generatedOrtShapePinningEnd = 'generated-ort-shape-pinning-end';

export const generatedPixelsBegin = 'generated-pixels-begin';
let byteToF32Table: Float32Array | null = null;
export function ensureByteToF32(): Float32Array {
  if (!byteToF32Table) {
    const table = new Float32Array(256);
    for (let i = 0; i < 256; i += 1) table[i] = i / 255;
    byteToF32Table = table;
  }
  return byteToF32Table;
}

export const isLittleEndian = ((): boolean => {
  try {
    const probe = new ArrayBuffer(2);
    new DataView(probe).setUint16(0, 1, true);
    return new Uint16Array(probe)[0] === 1;
  } catch {
    return false;
  }
})();

export function packedRgbaView(bytes: Uint8Array, length?: number): Uint32Array | null {
  try {
    if (!isLittleEndian || bytes.byteOffset % 4 !== 0) return null;
    if (length === undefined) {
      if (bytes.byteLength % 4 !== 0) return null;
      length = bytes.byteLength >>> 2;
    }
    return new Uint32Array(bytes.buffer, bytes.byteOffset, length);
  } catch {
    return null;
  }
}

export function packRgbaWord(r: number, g: number, b: number): number {
  return (r | (g << 8) | (b << 16) | 0xff000000) >>> 0;
}
export const generatedPixelsEnd = 'generated-pixels-end';

export const generatedComposeKernelsBegin = 'generated-compose-kernels-begin';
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
export const generatedComposeKernelsEnd = 'generated-compose-kernels-end';

type OrtModule = typeof import('onnxruntime-web');

interface SessionCacheEntry {
  session: InferenceSession;
  ep: string;
  preferGpuOutputs: boolean;
  url: string;
  lastUsed?: number;
}

interface WorkerPixelsModule {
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

type WorkerError = Error & { replyCode: string };

interface WorkerScope {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  onmessage: ((event: MessageEvent) => void) | null;
}

const workerScope = self as unknown as WorkerScope;

async function tensorFloats(tensor: Tensor): Promise<Float32Array> {
  const download = (tensor as Tensor & { download?: unknown }).download;
  if (typeof download === 'function') {
    return await (download as (this: Tensor) => Promise<Float32Array>).call(tensor);
  }
  return tensor.data as Float32Array;
}


let ort: OrtModule | null = null;
const sessions = new Map<string, SessionCacheEntry>();
const MAX_CACHED_SESSIONS = 16;
const SESSION_IDLE_TTL_MS = 5 * 60 * 1000;
function cacheSession(cacheKey: string, entry: SessionCacheEntry): void {
  entry.lastUsed = Date.now();
  if (sessions.has(cacheKey)) sessions.delete(cacheKey);
  sessions.set(cacheKey, entry);
  while (sessions.size > MAX_CACHED_SESSIONS) {
    const oldest = sessions.keys().next();
    if (oldest.done) break;
    sessions.delete(oldest.value);
  }
}

export function purgeModelSessions(modelUrl: string): void {
  const prefix = `${modelUrl}|`;
  for (const key of [...sessions.keys()]) {
    if (key === modelUrl || key.startsWith(prefix)) sessions.delete(key);
  }
}

function purgeSessionsResolvedTo(url: string): void {
  for (const [key, entry] of sessions) {
    if (entry.url === url) sessions.delete(key);
  }
}

let fp16Disabled = false;
let sessionCreateTimeoutMs = 30000;

const WORKER_REPLY_TIMEOUT = 'worker-timeout';
const WORKER_REPLY_FAILED = 'worker-failed';

function workerError(code: string, message: string): WorkerError {
  const error = new Error(message) as WorkerError;
  error.replyCode = code;
  return error;
}

export function __setSessionCreateTimeoutForTests(ms: number): void {
  sessionCreateTimeoutMs = ms;
}

let ortLoader: ((url: string) => Promise<unknown>) | null = null;
export function __setOrtLoaderForTests(loader: ((url: string) => Promise<unknown>) | null): void {
  ortLoader = loader;
}

function importOrt(url: string): Promise<OrtModule> {
  if (ortLoader) return ortLoader(url) as Promise<OrtModule>;
  return import(/* webpackIgnore: true */ url) as Promise<OrtModule>;
}

export async function getSession(
  modelUrl: string,
  modelUrlFp16: string | null,
  inputBatch: number,
  inputHeight: number,
  inputWidth: number,
  outputHeight: number,
  outputWidth: number,
  wantGpuBuffer = true,
): Promise<SessionCacheEntry> {
  const cacheKey = [
    modelUrl,
    modelUrlFp16 ?? '',
    inputBatch, inputHeight, inputWidth,
    outputHeight, outputWidth,
    wantGpuBuffer ? 'gpu-buffer' : 'gpu',
  ].join('|');
  const cached = sessions.get(cacheKey);
  if (cached) {
    if (Date.now() - (cached.lastUsed ?? 0) > SESSION_IDLE_TTL_MS) {
      sessions.delete(cacheKey);
    } else {
      cached.lastUsed = Date.now();
      sessions.delete(cacheKey);
      sessions.set(cacheKey, cached);
      return cached;
    }
  }
  if (!ort) throw new Error('worker not initialised');

  const attempts: Array<{ url: string; useGpuBuffer: boolean }> = [];
  if (wantGpuBuffer) {
    if (!fp16Disabled && modelUrlFp16 && modelUrlFp16 !== modelUrl) {
      attempts.push({ url: modelUrlFp16, useGpuBuffer: true });
      attempts.push({ url: modelUrlFp16, useGpuBuffer: false });
    }
    attempts.push({ url: modelUrl, useGpuBuffer: true });
    attempts.push({ url: modelUrl, useGpuBuffer: false });
  } else {
    if (!fp16Disabled && modelUrlFp16 && modelUrlFp16 !== modelUrl) {
      attempts.push({ url: modelUrlFp16, useGpuBuffer: false });
    }
    attempts.push({ url: modelUrl, useGpuBuffer: false });
  }

  let lastError: unknown = null;
  for (const attempt of attempts) {
    if (fp16Disabled && modelUrlFp16 && attempt.url === modelUrlFp16) continue;
    try {
      const pendingCreate = ort.InferenceSession.create(attempt.url, {
        executionProviders: ['webgpu'],
        ...(attempt.useGpuBuffer ? { preferredOutputLocation: 'gpu-buffer', enableMemPattern: false } : { enableMemPattern: false }),
        freeDimensionOverrides: buildFreeDimensionOverrides({
          batchSize: inputBatch,
          height: inputHeight,
          width: inputWidth,
          outHeight: outputHeight,
          outWidth: outputWidth,
        }),
      });
      let timedOut = false;
      void pendingCreate.then(
        late => {
          if (!timedOut || sessions.has(cacheKey)) return;
          if (fp16Disabled && attempt.url === modelUrlFp16) return;
          cacheSession(cacheKey, {
            session: late,
            ep: 'webgpu',
            preferGpuOutputs: attempt.useGpuBuffer,
            url: attempt.url,
          });
        },
        () => {},
      );
      let timer: ReturnType<typeof setTimeout> | undefined;
      let session: InferenceSession;
      try {
        session = await Promise.race<InferenceSession>([
          pendingCreate,
          new Promise((_, reject) => {
            timer = setTimeout(() => {
              timedOut = true;
              reject(workerError(WORKER_REPLY_TIMEOUT, `RealESRGAN session creation timed out after ${sessionCreateTimeoutMs}ms (${attempt.url})`));
            }, sessionCreateTimeoutMs);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
      const entry = {
        session,
        ep: 'webgpu',
        preferGpuOutputs: attempt.useGpuBuffer,
        url: attempt.url,
      };
      cacheSession(cacheKey, entry);
      return entry;
    } catch (error) {
      if (!fp16Disabled && modelUrlFp16 && modelUrlFp16 !== modelUrl
        && attempt.url === modelUrlFp16 && isShaderCompileError(error)) {
        fp16Disabled = true;
        purgeSessionsResolvedTo(modelUrlFp16);
      }
      lastError = error;
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error(typeof lastError === 'string' && lastError ? lastError : 'RealESRGAN session creation failed.');
}

export async function handleInit(message: WorkerInitMessage): Promise<void> {
  workerVerbose = message.verbose === true;
  try {
    ort = await importOrt(message.ortUrl);
    ort.env.wasm.wasmPaths = message.wasmDir;
    ort.env.wasm.numThreads = 1;
    ort.env.wasm.proxy = false;
    if (typeof message.pixelsUrl === 'string' && message.pixelsUrl) {
      pixelsWasmUrl = message.pixelsUrl;
    }
    workerScope.postMessage({ type: 'init', ok: true });
  } catch (error) {
    workerScope.postMessage({ type: 'init', ok: false, error: String(error) });
  }
}

const RUN_TIMEOUT_MS = 8000;

function isShapePinnedBufferError(error: unknown): boolean {
  if (/Shape mismatch attempting to re-use buffer/i.test(String(error))) return true;
  const message = (error as { message?: unknown } | null)?.message;
  return typeof message === 'string' && message.includes(`timed out after ${RUN_TIMEOUT_MS}ms`);
}

async function runShapePinned(
  session: InferenceSession,
  inputName: string,
  tensor: Tensor,
  _outputName: string,
  rebuildSession: () => Promise<SessionCacheEntry>,
): Promise<Record<string, Tensor>> {
  const runWithTimeout = (sess: InferenceSession): Promise<Record<string, Tensor>> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const result = Promise.race<Record<string, Tensor>>([
      sess.run({ [inputName]: tensor }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(workerError(WORKER_REPLY_TIMEOUT, `RealESRGAN session.run timed out after ${RUN_TIMEOUT_MS}ms`)), RUN_TIMEOUT_MS);
      }),
    ]);
    return result.finally(() => clearTimeout(timer));
  };
  try {
    return await runWithTimeout(session);
  } catch (error) {
    if (!isShapePinnedBufferError(error)) throw error;
    console.warn('[RealESRGAN worker] shape-pinned output buffer hit; rebuilding session');
    const fresh = await rebuildSession();
    return await runWithTimeout(fresh.session);
  }
}

function isShaderCompileError(error: unknown): boolean {
  return /Invalid ShaderModule|failed to create.*compute pipeline/i.test(String(error));
}

let batchedTilesDisabled = false;
let batchedDowngradeLogged = false;
let batchedTimeoutStreak = 0;
const BATCHED_TIMEOUT_STRIKES = 3;

function isBatchTimeout(error: unknown): boolean {
  return !!error && (error as { replyCode?: unknown }).replyCode === WORKER_REPLY_TIMEOUT;
}


let pixelsWasmUrl: string | null = null;
let workerVerbose = false;
let pixelsModule: WorkerPixelsModule | null = null;
let pixelsDowngradeLogged = false;
let pixelsLoader: ((url: string) => Promise<unknown>) | null = null;
let pixelsLoadPromise: Promise<WorkerPixelsModule | null> | null = null;
let pixelsNextRetryAt = 0;
const PIXELS_LOAD_RETRY_COOLDOWN_MS = 60_000;

export function __setPixelsLoaderForTests(loader: ((url: string) => Promise<unknown>) | null): void {
  pixelsLoader = loader;
}

export function __setPixelsModuleForTests(mod: WorkerPixelsModule | null): void {
  pixelsModule = mod;
}

const PIXELS_EXPORTS = ['memory', 'stage_ptr', 'compose_exec', 'compose_single_exec', 'compose_output_ptr', 'compose_output_len'];

async function defaultPixelsLoader(url: string): Promise<WorkerPixelsModule> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`pixels.wasm fetch failed: ${response.status}`);
  const bytes = await response.arrayBuffer();
  const { instance } = await WebAssembly.instantiate(bytes, {});
  return instance.exports as unknown as WorkerPixelsModule;
}

async function ensurePixelsModule(): Promise<WorkerPixelsModule | null> {
  if (pixelsModule) return pixelsModule;
  if (pixelsLoadPromise) return pixelsLoadPromise;
  if (Date.now() < pixelsNextRetryAt) return null;
  pixelsLoadPromise = loadPixelsModule().finally(() => {
    pixelsLoadPromise = null;
  });
  return pixelsLoadPromise;
}

async function loadPixelsModule(): Promise<WorkerPixelsModule | null> {
  try {
    if (!pixelsWasmUrl) return null;
    const load = pixelsLoader ?? defaultPixelsLoader;
    const loaded: unknown = await load(pixelsWasmUrl);
    for (const name of PIXELS_EXPORTS) {
      if (!loaded || typeof (loaded as Record<string, unknown>)[name] === 'undefined') {
        throw new Error(`pixels.wasm missing export ${name}`);
      }
    }
    pixelsModule = loaded as WorkerPixelsModule;
  } catch (error) {
    if (workerVerbose) console.warn('[RealESRGAN worker] pixels.wasm unavailable; JS compose fallback', error);
    pixelsModule = null;
    pixelsNextRetryAt = Date.now() + PIXELS_LOAD_RETRY_COOLDOWN_MS;
  }
  return pixelsModule;
}

function disablePixelsModule(error: unknown): void {
  if (pixelsModule !== null) {
    if (!pixelsDowngradeLogged) {
      pixelsDowngradeLogged = true;
      if (workerVerbose) console.warn('[RealESRGAN worker] pixels.wasm failed; JS compose fallback for this worker life', error);
    }
    pixelsModule = null;
  }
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

function composeSingleWasm(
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

function composeMultiWasm(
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

async function composeFrameOutput(
  inferred: { tiles: ComposedGeometryTile[]; batched: Float32Array | null },
  planTiles: ReadonlyArray<GeometryTile>,
  tileW: number,
  tileH: number,
  outWidth: number,
  outHeight: number,
  featherWindow: number,
  downscaleTarget: { width: number; height: number } | null,
): Promise<{ rgba: Uint8Array; path: string; downscaled: boolean }> {
  const mod = await ensurePixelsModule();
  if (planTiles.length === 1 && inferred.tiles.length === 1) {
    const rgb = inferred.tiles[0]!.rgb;
    if (mod !== null) {
      try {
        const composed = composeSingleWasm(mod, rgb, outWidth, outHeight, downscaleTarget);
        return { rgba: composed.rgba, path: 'cpu-single-wasm', downscaled: composed.downscaled };
      } catch (error) {
        disablePixelsModule(error);
      }
    }
    return { rgba: composeSingleTileToRgba8(rgb, outWidth, outHeight), path: 'cpu-single-gpu', downscaled: false };
  }
  if (mod !== null && inferred.batched) {
    try {
      const composed = composeMultiWasm(mod, inferred.batched, planTiles, tileW * 4, tileH * 4, outWidth, outHeight, featherWindow, downscaleTarget);
      return {
        rgba: composed.rgba,
        path: 'cpu-tiles-wasm',
        downscaled: composed.downscaled,
      };
    } catch (error) {
      disablePixelsModule(error);
    }
  }
  return {
    rgba: composeTilesToRgba8(inferred.tiles, outWidth, outHeight, featherWindow),
    path: planTiles.length > 1
      ? (inferred.batched ? 'cpu-tiles-batched-gpu' : 'cpu-tiles-sequential-gpu')
      : 'cpu-tiles-gpu',
    downscaled: false,
  };
}




const floatBatchPool: Float32Array[] = [];
function acquireFloatBatch(floats: number): Float32Array {
  for (let i = floatBatchPool.length - 1; i >= 0; i -= 1) {
    if (floatBatchPool[i]!.length === floats) return floatBatchPool.splice(i, 1)[0]!;
  }
  return new Float32Array(floats);
}
function releaseFloatBatch(buffer: Float32Array): void {
  if (floatBatchPool.length < 4) floatBatchPool.push(buffer);
}

function isFullFrameTile(tiles: ReadonlyArray<GeometryTile>, width: number, height: number): boolean {
  const tile = tiles[0];
  return tiles.length === 1 && tile !== undefined
    && tile.x === 0 && tile.y === 0
    && tile.width === width && tile.height === height;
}

async function runBatchedTiles(
  message: WorkerInferMessage,
  tiles: ReadonlyArray<GeometryTile>,
  tileW: number,
  tileH: number,
  probe: { url: string | null },
): Promise<{ tiles: ComposedGeometryTile[]; batched: Float32Array }> {
  const batchCount = tiles.length;
  const sessInfo = await getSession(
    message.modelUrl, message.modelUrlFp16, batchCount, tileH, tileW, tileH * 4, tileW * 4, false,
  );
  probe.url = sessInfo.url;
  const session = sessInfo.session;
  const inputName = session.inputNames[0] ?? 'input';
  const outputName = session.outputNames[0] ?? 'output';
  const pooled = message.rgbaInput === true || !isFullFrameTile(tiles, message.width, message.height);
  const batch = pooled
    ? acquireFloatBatch(tiles.length * 3 * tileW * tileH)
    : message.data as Float32Array;
  try {
    if (message.rgbaInput === true) {
      unpackRgbaToTileBatch(message.data as Uint8Array, message.width, message.height, tiles, batch);
    } else if (pooled) {
      stackTilesToBatch(message.data as Float32Array, message.width, message.height, tiles, batch);
    }
    const tensor = new ort!.Tensor('float32', batch, [batchCount, 3, tileH, tileW]);
    const result = await runShapePinned(session, inputName, tensor, outputName, async () => {
      purgeModelSessions(message.modelUrl);
      const fresh = await getSession(
        message.modelUrl, message.modelUrlFp16, batchCount, tileH, tileW, tileH * 4, tileW * 4, false,
      );
      probe.url = fresh.url;
      return fresh;
    });
    const output = result[outputName];
    if (!output) throw new Error('RealESRGAN inference returned no output tensor.');
    const batched = await tensorFloats(output);
    return { tiles: splitBatchedOutput(batched, tiles), batched };
  } finally {
    if (pooled) releaseFloatBatch(batch);
  }
}

async function runSequentialTiles(
  message: WorkerInferMessage,
  tiles: ReadonlyArray<GeometryTile>,
  tileW: number,
  tileH: number,
  probe: { url: string | null },
): Promise<ComposedGeometryTile[]> {
  const sessInfo = await getSession(
    message.modelUrl, message.modelUrlFp16, 1, tileH, tileW, tileH * 4, tileW * 4, false,
  );
  probe.url = sessInfo.url;
  const session = sessInfo.session;
  const inputName = session.inputNames[0] ?? 'input';
  const outputName = session.outputNames[0] ?? 'output';
  const composed = [];
  for (const tile of tiles) {
    const pooled = message.rgbaInput === true || !isFullFrameTile(tiles, message.width, message.height);
    const tileRgb = pooled
      ? acquireFloatBatch(3 * tile.width * tile.height)
      : message.data as Float32Array;
    try {
      if (message.rgbaInput === true) {
        extractTileRgba(message.data as Uint8Array, message.width, tile.x, tile.y, tile.width, tile.height, tileRgb);
      } else if (pooled) {
        extractTilePlanar(message.data as Float32Array, message.width, message.height, tile.x, tile.y, tile.width, tile.height, tileRgb);
      }
      const tensor = new ort!.Tensor('float32', tileRgb, [1, 3, tile.height, tile.width]);
      const result = await runShapePinned(session, inputName, tensor, outputName, async () => {
        purgeModelSessions(message.modelUrl);
        const fresh = await getSession(
          message.modelUrl, message.modelUrlFp16, 1, tileH, tileW, tileH * 4, tileW * 4, false,
        );
        probe.url = fresh.url;
        return fresh;
      });
      const output = result[outputName];
      if (!output) throw new Error('RealESRGAN inference returned no output tensor.');
      composed.push({ ...tile, rgb: await tensorFloats(output) });
    } finally {
      if (pooled) releaseFloatBatch(tileRgb);
    }
  }
  return composed;
}

export async function handleInfer(message: WorkerInferMessage): Promise<void> {
  try {
  if (!ort) throw new Error('worker not initialised');
  const width = message.width;
  const height = message.height;
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    throw new Error(`Invalid RealESRGAN frame dimensions: ${width}x${height}.`);
  }
  const rgbaInput = message.rgbaInput === true;
  if (rgbaInput) {
    const expectedRgbaLength = 4 * width * height;
    if (!(message.data instanceof Uint8Array) || message.data.length !== expectedRgbaLength) {
      throw new Error(`Invalid RGBA input length: expected ${expectedRgbaLength}, got ${message.data?.length ?? 'unknown'}.`);
    }
  } else {
    const expectedInputLength = 3 * width * height;
    if (!(message.data instanceof Float32Array) || message.data.length !== expectedInputLength) {
      throw new Error(`Invalid RealESRGAN input length: expected ${expectedInputLength}, got ${message.data?.length ?? 'unknown'}.`);
    }
  }
  const outWidth = width * 4;
  const outHeight = height * 4;
    const downscaleTarget: { width: number; height: number } | null = (() => {
      const targetWidth = message.targetWidth;
      const targetHeight = message.targetHeight;
      if (targetWidth !== undefined && targetHeight !== undefined
          && Number.isInteger(targetWidth) && Number.isInteger(targetHeight)
          && targetWidth > 0 && targetHeight > 0
          && targetWidth <= outWidth && targetHeight <= outHeight
          && (targetWidth !== outWidth || targetHeight !== outHeight)) {
        return { width: targetWidth, height: targetHeight };
      }
      return null;
    })();
    const { tiles, featherWindow } = planWorkerFrame(width, height);
    const tileH = tiles[0]!.height;
    const tileW = tiles[0]!.width;

    let lastFramePath = 'cpu-tiles-gpu';
    let rgba = null;
    let tileReply = null;
    let frameDownscaled = false;
    let servedFp16 = false;
    for (let fp16Fallback = 0; ; fp16Fallback += 1) {
      const probe = { url: null };
      try {
        let inferred;
        if (!batchedTilesDisabled) {
          try {
            inferred = await runBatchedTiles(message, tiles, tileW, tileH, probe);
            batchedTimeoutStreak = 0;
          } catch (batchError) {
            if (isShaderCompileError(batchError)) throw batchError;
            if (isBatchTimeout(batchError) && batchedTimeoutStreak + 1 < BATCHED_TIMEOUT_STRIKES) {
              batchedTimeoutStreak += 1;
            } else {
              if (!batchedDowngradeLogged) {
                batchedDowngradeLogged = true;
                if (workerVerbose) console.warn('[RealESRGAN worker] batched tiles failed; sequential fallback for this worker life', batchError);
              }
              batchedTilesDisabled = true;
              batchedTimeoutStreak = 0;
            }
            inferred = {
              tiles: await runSequentialTiles(message, tiles, tileW, tileH, probe),
              batched: null,
            };
          }
        } else {
          inferred = {
            tiles: await runSequentialTiles(message, tiles, tileW, tileH, probe),
            batched: null,
          };
        }
        servedFp16 = message.modelUrlFp16 != null
          && message.modelUrlFp16 !== message.modelUrl
          && probe.url === message.modelUrlFp16;
        if (message.returnTiles === true) {
          const rects = tiles.map(t => ({ x: t.x, y: t.y, width: t.width, height: t.height }));
          if (inferred.batched) {
            tileReply = {
              data: inferred.batched,
              tileArrays: null,
              tiles: rects,
              featherWindow,
              outWidth,
              outHeight,
              path: 'tiles-batched',
              transfers: [inferred.batched.buffer],
            };
          } else {
            const tileArrays = inferred.tiles.map(t => new Float32Array(t.rgb));
            tileReply = {
              data: null,
              tileArrays,
              tiles: rects,
              featherWindow,
              outWidth,
              outHeight,
              path: 'tiles-sequential',
              transfers: tileArrays.map(a => a.buffer),
            };
          }
          break;
        }
        const composedResult = await composeFrameOutput(
          inferred, tiles, tileW, tileH, outWidth, outHeight, featherWindow, downscaleTarget,
        );
        rgba = composedResult.rgba;
        lastFramePath = composedResult.path;
        frameDownscaled = composedResult.downscaled === true;
        servedFp16 = message.modelUrlFp16 != null
          && message.modelUrlFp16 !== message.modelUrl
          && probe.url === message.modelUrlFp16;
        break;
      } catch (error) {
        const ranFp16 = message.modelUrlFp16 != null
          && message.modelUrlFp16 !== message.modelUrl
          && probe.url === message.modelUrlFp16;
        if (fp16Fallback === 0 && ranFp16 && isShaderCompileError(error)) {
          fp16Disabled = true;
          purgeSessionsResolvedTo(message.modelUrlFp16 as string);
          continue;
        }
        throw error;
      }
    }

    if (tileReply) {
      const reply: {
        type: string;
        id: number;
        ok: boolean;
        width: number;
        height: number;
        tiles: Array<{ x: number; y: number; width: number; height: number }>;
        featherWindow: number;
        path: string;
        fp16: boolean;
        data?: Float32Array;
        tileArrays?: Float32Array[];
      } = {
        type: 'infer',
        id: message.id,
        ok: true,
        width: tileReply.outWidth,
        height: tileReply.outHeight,
        tiles: tileReply.tiles,
        featherWindow: tileReply.featherWindow,
        path: tileReply.path,
        fp16: servedFp16,
      };
      if (tileReply.data) reply.data = tileReply.data;
      if (tileReply.tileArrays) reply.tileArrays = tileReply.tileArrays;
      workerScope.postMessage(reply, tileReply.transfers);
      return;
    }

    if (!rgba) throw new Error('RealESRGAN worker produced no output.');
    let finalWidth = outWidth;
    let finalHeight = outHeight;
    if (downscaleTarget) {
      if (!frameDownscaled) {
        rgba = downscaleRgba8Box(rgba, outWidth, outHeight, downscaleTarget.width, downscaleTarget.height);
      }
      finalWidth = downscaleTarget.width;
      finalHeight = downscaleTarget.height;
      lastFramePath = `${lastFramePath}-downscaled`;
    }

    workerScope.postMessage(
      {
        type: 'infer',
        id: message.id,
        ok: true,
        width: finalWidth,
        height: finalHeight,
        data: rgba,
        path: lastFramePath,
        fp16: servedFp16,
      },
      [rgba.buffer],
    );
  } catch (error) {
    const replyCode = (error as { replyCode?: unknown } | null)?.replyCode;
    const code = typeof replyCode === 'string' && replyCode ? replyCode : WORKER_REPLY_FAILED;
    workerScope.postMessage({ type: 'infer', id: message.id, ok: false, code, error: String(error) });
  }
}

export function resetWorkerStateForTests(): void {
  ort = null;
  sessions.clear();
  floatBatchPool.length = 0;
  fp16Disabled = false;
  batchedTilesDisabled = false;
  batchedDowngradeLogged = false;
  batchedTimeoutStreak = 0;
  pixelsWasmUrl = null;
  pixelsModule = null;
  pixelsLoadPromise = null;
  pixelsNextRetryAt = 0;
  pixelsDowngradeLogged = false;
  sessionCreateTimeoutMs = 30000;
}

workerScope.onmessage = event => {
  const data: unknown = event.data;
  if (!data || typeof data !== 'object') return;
  const type = (data as { type?: unknown }).type;
  if (type === 'init') {
    void handleInit(data as WorkerInitMessage);
  } else if (type === 'infer') {
    void handleInfer(data as WorkerInferMessage);
  }
};
