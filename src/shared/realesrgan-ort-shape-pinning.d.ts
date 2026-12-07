export type FreeDimensionOverrides = {
  batch_size: number;
  height: number;
  width: number;
  out_batch_size: number;
  out_height: number;
  out_width: number;
  readonly [dimensionName: string]: number;
};

export interface OrtShapeSpec {
  batchSize: number;
  height: number;
  width: number;
  outHeight: number;
  outWidth: number;
}

export declare function buildFreeDimensionOverrides(options: OrtShapeSpec): FreeDimensionOverrides;

export declare const ortShapePinningBegin: string;
export declare const ortShapePinningEnd: string;
