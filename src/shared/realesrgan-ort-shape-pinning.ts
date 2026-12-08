export const ortShapePinningBegin = 'ort-shape-pinning-begin';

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
export const ortShapePinningEnd = 'ort-shape-pinning-end';
