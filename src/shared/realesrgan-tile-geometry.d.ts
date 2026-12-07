export interface GeometryTile {
  x: number;
  y: number;
  width: number;
  height: number;
}

export declare function tileAxis(size: number, maxTile: number, overlap: number): number[];

export declare function defaultSingleTileMaxHeight(
  width: number,
  height: number,
  maxTileSize: number,
): number;

export declare function defaultOverlapFor(maxTileSize: number): number;

export declare function featherWindowForOverlap(overlap: number): number;

export declare function planUniformTiles(
  width: number,
  height: number,
  maxTileSize: number,
  overlap: number,
  singleTileMaxHeight: number,
): GeometryTile[];

export interface WorkerFrameGeometry {
  maxTileSize: number;
  overlap: number;
  singleTileMaxHeight: number;
  tiles: GeometryTile[];
  featherWindow: number;
}

export declare function planWorkerFrame(width: number, height: number): WorkerFrameGeometry;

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

export declare function adaptiveRealEsrganTiling(
  width: number,
  height: number,
  options?: Partial<TilePlanOptions>,
): TilePlanOptions;

export declare function planRealEsrganTiles(
  sourceWidth: number,
  sourceHeight: number,
  options: TilePlanOptions,
): TilePlan;

export declare const tileGeometryBegin: string;
export declare const tileGeometryEnd: string;
