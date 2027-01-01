import { REALESRGAN_PIXELS_WASM_CHUNK } from './realesrgan-models';
import { log } from '../utils/logger';

export interface PixelsWasmModule {
  memory: WebAssembly.Memory;
  stage_ptr: (kind: number, lenBytes: number) => number;
  compose_planar_exec: (
    outW: number, outH: number, feather: number, ntiles: number, tileOutW: number, tileOutH: number,
  ) => void;
  acc_output_ptr: () => number;
  acc_output_len: () => number;
  compose_exec?: (
    outW: number, outH: number, feather: number, ntiles: number, tileOutW: number, tileOutH: number,
  ) => void;
  compose_output_ptr?: () => number;
  compose_output_len?: () => number;
}

interface PixelsComposeTile {
  x: number;
  y: number;
  width: number;
  height: number;
  rgb: Float32Array;
}

const REQUIRED_FUNCTION_EXPORTS = [
  'stage_ptr',
  'compose_planar_exec',
  'acc_output_ptr',
  'acc_output_len',
] as const;

let pixelsModule: PixelsWasmModule | null = null;
let pixelsLoadPromise: Promise<PixelsWasmModule | null> | null = null;
let pixelsDisabled = false;
let pixelsDowngradeLogged = false;

function disablePixelsModule(error: unknown): void {
  pixelsModule = null;
  pixelsDisabled = true;
  if (!pixelsDowngradeLogged) {
    pixelsDowngradeLogged = true;
    log.warn('[RealESRGAN] pixels.wasm unavailable; JS fallback for this session', error);
  }
}

function defaultPixelsWasmUrl(): string | null {
  const runtime = (globalThis as {
    chrome?: { runtime?: { getURL?: (path: string) => string } };
  }).chrome?.runtime;
  if (!runtime || typeof runtime.getURL !== 'function') return null;
  try {
    return runtime.getURL(REALESRGAN_PIXELS_WASM_CHUNK);
  } catch {
    return null;
  }
}

async function loadPixelsModule(url?: string): Promise<PixelsWasmModule | null> {
  try {
    const resolvedUrl = url ?? defaultPixelsWasmUrl();
    if (!resolvedUrl) return null;
    const response = await fetch(resolvedUrl);
    if (!response.ok) throw new Error(`pixels.wasm fetch failed: ${response.status}`);
    const bytes = await response.arrayBuffer();
    const { instance } = await WebAssembly.instantiate(bytes, {});
    const raw = instance.exports as Record<string, unknown>;
    if (!(raw.memory instanceof WebAssembly.Memory)) {
      throw new Error('pixels.wasm missing export memory');
    }
    for (const name of REQUIRED_FUNCTION_EXPORTS) {
      if (typeof raw[name] !== 'function') throw new Error(`pixels.wasm missing export ${name}`);
    }
    const mod = raw as unknown as PixelsWasmModule;
    pixelsModule = mod;
    return mod;
  } catch (error) {
    disablePixelsModule(error);
    return null;
  }
}

export function startPixelsWasmLoad(url?: string): Promise<PixelsWasmModule | null> {
  if (pixelsModule) return Promise.resolve(pixelsModule);
  if (pixelsDisabled) return Promise.resolve(null);
  if (pixelsLoadPromise) return pixelsLoadPromise;
  pixelsLoadPromise = loadPixelsModule(url).finally(() => {
    pixelsLoadPromise = null;
  });
  return pixelsLoadPromise;
}

export function readyPixelsModule(): PixelsWasmModule | null {
  return pixelsDisabled ? null : pixelsModule;
}

export function __setPixelsModuleForTests(mod: PixelsWasmModule | null): void {
  pixelsModule = mod;
  if (mod === null) {
    pixelsDisabled = false;
    pixelsDowngradeLogged = false;
  }
}

let descriptorScratch = new Uint32Array(0);

function stageComposeTiles(
  mod: PixelsWasmModule,
  tiles: ReadonlyArray<PixelsComposeTile>,
  tileFloats: number,
): number {
  const first = tiles[0]!;
  const totalFloats = tiles.length * tileFloats;
  const batchOffset = mod.stage_ptr(0, totalFloats * 4);
  const batchView = new Float32Array(mod.memory.buffer, batchOffset, totalFloats);
  let batchCursor = 0;
  for (const tile of tiles) {
    batchView.set(tile.rgb, batchCursor);
    batchCursor += tileFloats;
  }
  const descriptorCount = tiles.length * 2;
  if (descriptorScratch.length < descriptorCount) {
    descriptorScratch = new Uint32Array(descriptorCount * 2);
  }
  for (let index = 0; index < tiles.length; index += 1) {
    const tile = tiles[index]!;
    descriptorScratch[index * 2] = tile.x * 4;
    descriptorScratch[index * 2 + 1] = tile.y * 4;
  }
  const descOffset = mod.stage_ptr(1, descriptorCount * 4);
  new Uint32Array(mod.memory.buffer, descOffset, descriptorCount)
    .set(descriptorScratch.subarray(0, descriptorCount));
  return first.width * 4;
}

function validateComposeTiles(
  tiles: ReadonlyArray<PixelsComposeTile>,
): { tileOutW: number; tileOutH: number; tileFloats: number } | null {
  if (tiles.length === 0) return null;
  const first = tiles[0]!;
  const tileOutW = first.width * 4;
  const tileOutH = first.height * 4;
  const tileFloats = 3 * tileOutW * tileOutH;
  for (const tile of tiles) {
    if (tile.width !== first.width || tile.height !== first.height) return null;
    if (tile.rgb.length !== tileFloats) return null;
  }
  return { tileOutW, tileOutH, tileFloats };
}

export function composePlanarTilesWasm(
  mod: PixelsWasmModule,
  tiles: ReadonlyArray<PixelsComposeTile>,
  outW: number,
  outH: number,
  feather: number,
  acc: Float32Array,
): boolean {
  if (typeof mod.stage_ptr !== 'function'
    || typeof mod.compose_planar_exec !== 'function'
    || typeof mod.acc_output_ptr !== 'function'
    || typeof mod.acc_output_len !== 'function') {
    return false;
  }
  const shape = validateComposeTiles(tiles);
  if (!shape) return false;
  const { tileOutW, tileOutH, tileFloats } = shape;
  if (acc.length !== 3 * outW * outH) return false;
  try {
    stageComposeTiles(mod, tiles, tileFloats);
    mod.compose_planar_exec(outW, outH, feather, tiles.length, tileOutW, tileOutH);
    if (mod.acc_output_len() !== acc.byteLength) {
      throw new Error(`pixels.wasm compose output ${mod.acc_output_len()}, expected ${acc.byteLength}.`);
    }
    const view = new Float32Array(mod.memory.buffer, mod.acc_output_ptr(), acc.length);
    acc.set(view);
    return true;
  } catch (error) {
    disablePixelsModule(error);
    return false;
  }
}

export function composeRgbaTilesWasm(
  mod: PixelsWasmModule,
  tiles: ReadonlyArray<PixelsComposeTile>,
  outW: number,
  outH: number,
  feather: number,
): Uint8Array<ArrayBuffer> | null {
  if (typeof mod.stage_ptr !== 'function'
    || typeof mod.compose_exec !== 'function'
    || typeof mod.compose_output_ptr !== 'function'
    || typeof mod.compose_output_len !== 'function') {
    return null;
  }
  const shape = validateComposeTiles(tiles);
  if (!shape) return null;
  const { tileOutW, tileOutH, tileFloats } = shape;
  try {
    stageComposeTiles(mod, tiles, tileFloats);
    mod.compose_exec(outW, outH, feather, tiles.length, tileOutW, tileOutH);
    const expected = outW * outH * 4;
    if (mod.compose_output_len() !== expected) {
      throw new Error(`pixels.wasm rgba compose output ${mod.compose_output_len()}, expected ${expected}.`);
    }
    return new Uint8Array(mod.memory.buffer, mod.compose_output_ptr(), expected);
  } catch (error) {
    disablePixelsModule(error);
    return null;
  }
}
