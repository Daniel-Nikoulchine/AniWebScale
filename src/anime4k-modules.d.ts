declare module 'anime4k-webgpu/core' {
  interface Pipeline {
    updateParam(param?: string, value?: unknown): void;
    pass(encoder: GPUCommandEncoder): void;
    getOutputTexture(): GPUTexture;
  }

  export class Conv2d implements Pipeline {
    constructor(options: {
      device: GPUDevice;
      inputTextures: GPUTexture[];
      shaderWGSL: string;
      name?: string;
    });
    updateParam(param?: string, value?: unknown): void;
    pass(encoder: GPUCommandEncoder): void;
    getOutputTexture(): GPUTexture;
  }

  export class DepthToSpace implements Pipeline {
    constructor(options: { device: GPUDevice; inputTextures: GPUTexture[]; name?: string });
    updateParam(param?: string, value?: unknown): void;
    pass(encoder: GPUCommandEncoder): void;
    getOutputTexture(): GPUTexture;
  }

  export class Overlay implements Pipeline {
    constructor(options: {
      device: GPUDevice;
      inputTextures: GPUTexture[];
      outputTextureSize: number[];
      fragmentWGSL?: string;
      name?: string;
    });
    updateParam(param?: string, value?: unknown): void;
    pass(encoder: GPUCommandEncoder): void;
    getOutputTexture(): GPUTexture;
  }
}

declare module 'anime4k-webgpu/quality-m' {
  export const CNNM: import('./core/pipeline-types').PipelineConstructor;
  export const CNNSoftM: import('./core/pipeline-types').PipelineConstructor;
  export const CNNx2M: import('./core/pipeline-types').PipelineConstructor;
}

declare module 'anime4k-webgpu/quality-m-cnn' {
  export const CNNM: import('./core/pipeline-types').PipelineConstructor;
}

declare module 'anime4k-webgpu/quality-m-soft' {
  export const CNNSoftM: import('./core/pipeline-types').PipelineConstructor;
}

declare module 'anime4k-webgpu/quality-m-x2' {
  export const CNNx2M: import('./core/pipeline-types').PipelineConstructor;
}

declare module 'anime4k-webgpu/cnn-vl' {
  export const CNNVL: import('./core/pipeline-types').PipelineConstructor;
}

declare module 'anime4k-webgpu/cnn-soft-vl' {
  export const CNNSoftVL: import('./core/pipeline-types').PipelineConstructor;
}

declare module 'anime4k-webgpu/cnnx2-vl' {
  export const CNNx2VL: import('./core/pipeline-types').PipelineConstructor;
}

declare module 'anime4k-webgpu/denoise-cnnx2-vl' {
  export const DenoiseCNNx2VL: import('./core/pipeline-types').PipelineConstructor;
}

declare module 'anime4k-webgpu/cnn-ul' {
  export const CNNUL: import('./core/pipeline-types').PipelineConstructor;
}

declare module 'anime4k-webgpu/cnnx2-ul' {
  export const CNNx2UL: import('./core/pipeline-types').PipelineConstructor;
}

interface Anime4kModelShard {
  kernels: Readonly<Record<string, string>>;
  softOutput?: string;
}

declare module 'anime4k-model/cnn-soft-ul' {
  const model: Anime4kModelShard;
  export default model;
}

declare module 'anime4k-model/denoise-cnn-x2-m' {
  const model: Anime4kModelShard;
  export default model;
}

declare module 'anime4k-model/denoise-cnn-x2-ul' {
  const model: Anime4kModelShard;
  export default model;
}
