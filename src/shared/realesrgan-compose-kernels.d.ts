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

export declare function splitBatchedOutput(
  batched: Float32Array,
  tiles: ReadonlyArray<{ x: number; y: number; width: number; height: number }>,
): Array<{ x: number; y: number; width: number; height: number; rgb: Float32Array }>;

export declare const composeKernelsBegin: string;
export declare const composeKernelsEnd: string;
