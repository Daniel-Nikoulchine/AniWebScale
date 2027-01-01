export {
  clampTextureLoadCoordinates,
  preserveAnime4KIntermediateRange,
  stripOutOfBoundsGuard,
} from './wgsl/scan';
export {
  fuseConvShaders,
  optimizeConvShader,
  expandSingleDepthConvShader,
  foldShaderIntoOrigin,
  convGroupBase,
} from './wgsl/conv-fusion';
export {
  encodeAnime4KPass,
  flushAnime4KPasses,
  dispatchAnime4KCompute,
  discardPendingAnime4KConvs,
  prepareAnime4KConvs,
  Anime4KComputePipeline,
  anime4kDeviceHasShaderF16,
  createAnime4KShaderDevice,
} from './wgsl/vendor-policy';
