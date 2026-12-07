
export const tileGeometryBegin = 'tile-geometry-begin';
export function tileAxis(size, maxTile, overlap) {
  if (size <= maxTile) return [0];
  const stride = maxTile - overlap;
  const positions = [];
  let position = 0;
  while (position + maxTile < size) {
    positions.push(position);
    position += stride;
  }
  positions.push(size - maxTile);
  return positions;
}

export function defaultSingleTileMaxHeight(width, height, maxTileSize) {
  if (maxTileSize >= 512 && width * height <= 1024 * 576) return 576;
  return Math.min(576, maxTileSize);
}

export function defaultOverlapFor(maxTileSize) {
  return Math.min(24, Math.floor(maxTileSize / 16));
}

export function featherWindowForOverlap(overlap) {
  return Math.max(1, overlap * 2);
}

export function planUniformTiles(width, height, maxTileSize, overlap, singleTileMaxHeight) {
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
  const positions = (size) => tileAxis(size, maxTileSize, overlap);
  const tiles = [];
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

export function planWorkerFrame(width, height) {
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


export function adaptiveRealEsrganTiling(
  width,
  height,
  options = {},
) {
  const pixels = width * height;
  const maxTileSize = options.maxTileSize ?? (pixels >= 1920 * 1080 ? 384 : 512);
  const overlap = options.overlap ?? defaultOverlapFor(maxTileSize);
  return {
    maxTileSize,
    overlap: Math.min(overlap, Math.max(0, maxTileSize - 1)),
    singleTileMaxHeight: options.singleTileMaxHeight ?? defaultSingleTileMaxHeight(width, height, maxTileSize),
  };
}

export function planRealEsrganTiles(sourceWidth, sourceHeight, options) {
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
