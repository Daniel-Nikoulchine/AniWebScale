import type { GeometryTile } from '../shared/realesrgan-tile-geometry.js';
import type { WorkerInferMessage, WorkerInitMessage } from '../shared/realesrgan-worker-protocol.js';

export declare function planUniformTiles(
  width: number,
  height: number,
  maxTileSize: number,
  overlap: number,
  singleTileMaxHeight: number,
): GeometryTile[];

export declare function defaultSingleTileMaxHeight(
  width: number,
  height: number,
  maxTileSize: number,
): number;

export declare function tileAxis(size: number, maxTile: number, overlap: number): number[];

export declare function defaultOverlapFor(maxTileSize: number): number;

export declare function featherWindowForOverlap(overlap: number): number;

export declare function planWorkerFrame(width: number, height: number): {
  maxTileSize: number;
  overlap: number;
  singleTileMaxHeight: number;
  tiles: GeometryTile[];
  featherWindow: number;
};

export declare function stackTilesToBatch(
  inputRgb: Float32Array,
  sourceWidth: number,
  sourceHeight: number,
  tiles: Array<{ x: number; y: number; width: number; height: number }>,
  outBuffer?: Float32Array,
): Float32Array;

export declare function extractTilePlanar(
  inputRgb: Float32Array,
  sourceWidth: number,
  sourceHeight: number,
  x: number,
  y: number,
  tileWidth: number,
  tileHeight: number,
  outBuffer?: Float32Array,
): Float32Array;

export declare function cachedFeatherRamp(length: number, featherWindow: number): Float32Array;

export declare function unpackRgbaToTileBatch(
  rgba: Uint8Array,
  sourceWidth: number,
  sourceHeight: number,
  tiles: Array<{ x: number; y: number; width: number; height: number }>,
  outBuffer?: Float32Array,
): Float32Array;

export declare function extractTileRgba(
  rgba: Uint8Array,
  sourceWidth: number,
  x: number,
  y: number,
  tileWidth: number,
  tileHeight: number,
  outBuffer?: Float32Array,
): Float32Array;

export declare function splitBatchedOutput(
  batched: Float32Array,
  tiles: Array<{ x: number; y: number; width: number; height: number }>,
): Array<{ x: number; y: number; width: number; height: number; rgb: Float32Array }>;

export declare function composeSingleTileToRgba8(
  rgb: Float32Array,
  width: number,
  height: number,
): Uint8Array;

export declare function composeTilesToRgba8(
  tiles: Array<{ x: number; y: number; width: number; height: number; rgb: Float32Array }>,
  outWidth: number,
  outHeight: number,
  featherWindow: number,
): Uint8Array;

export declare function rewriteF16Bitcast(code: string): string;

export declare function ensureByteToF32(): Float32Array;

export declare const isLittleEndian: boolean;

export declare function packedRgbaView(bytes: Uint8Array, length?: number): Uint32Array | null;

export declare function packRgbaWord(r: number, g: number, b: number): number;

declare function installF16RewriteHook(gpu?: GPU): void;

export declare function buildFreeDimensionOverrides(options: {
  batchSize: number;
  height: number;
  width: number;
  outHeight: number;
  outWidth: number;
}): {
  batch_size: number;
  height: number;
  width: number;
  out_batch_size: number;
  out_height: number;
  out_width: number;
};

export declare function downscaleRgba8Box(
  rgba: Uint8Array,
  srcWidth: number,
  srcHeight: number,
  dstWidth: number,
  dstHeight: number,
): Uint8Array;

export declare function purgeModelSessions(modelUrl: string): void;

export declare function getSession(
  modelUrl: string,
  modelUrlFp16: string | null,
  inputBatch: number,
  inputHeight: number,
  inputWidth: number,
  outputHeight: number,
  outputWidth: number,
  wantGpuBuffer?: boolean,
): Promise<unknown>;

declare function runShapePinned(
  session: unknown,
  inputName: string,
  tensor: unknown,
  outputName: string,
  rebuildSession: () => Promise<unknown>,
): Promise<Record<string, unknown>>;

export declare function handleInit(message: WorkerInitMessage): Promise<void>;

export declare function handleInfer(message: WorkerInferMessage): Promise<void>;

export declare function __setPixelsLoaderForTests(
  loader: ((url: string) => Promise<unknown>) | null,
): void;

export declare function __setPixelsModuleForTests(mod: unknown): void;

export declare function resetWorkerStateForTests(): void;

export declare function __setSessionCreateTimeoutForTests(ms: number): void;

export declare function __setOrtLoaderForTests(
  loader: ((url: string) => Promise<unknown>) | null,
): void;

export declare const generatedTileGeometryBegin: string;
export declare const generatedTileGeometryEnd: string;
export declare const generatedOrtShapePinningBegin: string;
export declare const generatedOrtShapePinningEnd: string;
export declare const generatedPixelsBegin: string;
export declare const generatedPixelsEnd: string;
export declare const generatedComposeKernelsBegin: string;
export declare const generatedComposeKernelsEnd: string;
