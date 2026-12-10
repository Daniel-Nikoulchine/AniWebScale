export interface WgslSrLayerMeta {
  cin: number;
  cout: number;
  weightOffset: number;
  biasOffset: number;
  slopeOffset: number;
}
export const WGSL_SR_LAYERS: ReadonlyArray<WgslSrLayerMeta> = [
  { cin: 3, cout: 64, weightOffset: 0, biasOffset: 0, slopeOffset: 64 },
  { cin: 64, cout: 64, weightOffset: 2304, biasOffset: 128, slopeOffset: 192 },
  { cin: 64, cout: 64, weightOffset: 39168, biasOffset: 256, slopeOffset: 320 },
  { cin: 64, cout: 64, weightOffset: 76032, biasOffset: 384, slopeOffset: 448 },
  { cin: 64, cout: 64, weightOffset: 112896, biasOffset: 512, slopeOffset: 576 },
  { cin: 64, cout: 64, weightOffset: 149760, biasOffset: 640, slopeOffset: 704 },
  { cin: 64, cout: 64, weightOffset: 186624, biasOffset: 768, slopeOffset: 832 },
  { cin: 64, cout: 64, weightOffset: 223488, biasOffset: 896, slopeOffset: 960 },
  { cin: 64, cout: 64, weightOffset: 260352, biasOffset: 1024, slopeOffset: 1088 },
  { cin: 64, cout: 64, weightOffset: 297216, biasOffset: 1152, slopeOffset: 1216 },
  { cin: 64, cout: 64, weightOffset: 334080, biasOffset: 1280, slopeOffset: 1344 },
  { cin: 64, cout: 64, weightOffset: 370944, biasOffset: 1408, slopeOffset: 1472 },
  { cin: 64, cout: 64, weightOffset: 407808, biasOffset: 1536, slopeOffset: 1600 },
  { cin: 64, cout: 64, weightOffset: 444672, biasOffset: 1664, slopeOffset: 1728 },
  { cin: 64, cout: 64, weightOffset: 481536, biasOffset: 1792, slopeOffset: 1856 },
  { cin: 64, cout: 64, weightOffset: 518400, biasOffset: 1920, slopeOffset: 1984 },
  { cin: 64, cout: 64, weightOffset: 555264, biasOffset: 2048, slopeOffset: 2112 },
  { cin: 64, cout: 48, weightOffset: 592128, biasOffset: 2176, slopeOffset: -1 },
];
export const WGSL_SR_WEIGHT_F16_COUNT = 619776;
export const WGSL_SR_PARAM_F32_COUNT = 2224;
