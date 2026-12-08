export interface GeometryTile {
  x: number;
  y: number;
  width: number;
  height: number;
}

export const tileGeometryBegin = 'tile-geometry-begin';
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

export interface WorkerFrameGeometry {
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
export const tileGeometryEnd = 'tile-geometry-end';

export interface TilePlanOptions {
  maxTileSize: number;
  overlap: number;
  singleTileMaxHeight: number;
}

export interface TilePlan {
  sourceWidth: number;
  sourceHeight: number;
  tiles: GeometryTile[];
}

export function adaptiveRealEsrganTiling(
  width: number,
  height: number,
  options: Partial<TilePlanOptions> = {},
): TilePlanOptions {
  const pixels = width * height;
  const maxTileSize = options.maxTileSize ?? (pixels >= 1920 * 1080 ? 384 : 512);
  const overlap = options.overlap ?? defaultOverlapFor(maxTileSize);
  return {
    maxTileSize,
    overlap: Math.min(overlap, Math.max(0, maxTileSize - 1)),
    singleTileMaxHeight: options.singleTileMaxHeight ?? defaultSingleTileMaxHeight(width, height, maxTileSize),
  };
}

export function planRealEsrganTiles(
  sourceWidth: number,
  sourceHeight: number,
  options: TilePlanOptions,
): TilePlan {
  return {
    sourceWidth,
    sourceHeight,
    tiles: planUniformTiles(
      sourceWidth,
      sourceHeight,
      options.maxTileSize,
      options.overlap,
      options.singleTileMaxHeight,
    ),
  };
}
