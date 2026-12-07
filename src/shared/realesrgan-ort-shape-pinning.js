export const ortShapePinningBegin = 'ort-shape-pinning-begin';

export function buildFreeDimensionOverrides(options) {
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
