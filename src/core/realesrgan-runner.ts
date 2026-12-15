import type { TextureUpdate } from '../shared/realesrgan-regions';
import type { ContentRect } from '../shared/realesrgan-letterbox';
import type { RealEsrganPrecision } from '../types';
import type { TiledInferenceResult } from '../shared/realesrgan-tensor';

export interface RealEsrganFrameResult {
  data: Uint8Array<ArrayBuffer>;
  width: number;
  height: number;
  precision?: RealEsrganPrecision;
  tiles?: TiledInferenceResult;
}

type RealEsrganRunnerKind = 'worker' | 'native' | 'wgpu';

export interface RealEsrganInferenceRunner {
  runFrame(
    modelUrl: string,
    modelUrlFp16: string | null,
    width: number,
    height: number,
    data: Float32Array,
    targetWidth?: number,
    targetHeight?: number,
  ): Promise<RealEsrganFrameResult>;
  runFrameRgba?(
    modelUrl: string,
    width: number,
    height: number,
    data: Uint8Array,
    targetWidth?: number,
    targetHeight?: number,
  ): Promise<RealEsrganFrameResult>;
  runFrameRgbaInput?(
    modelUrl: string,
    modelUrlFp16: string | null,
    width: number,
    height: number,
    data: Uint8Array,
    targetWidth?: number,
    targetHeight?: number,
  ): Promise<RealEsrganFrameResult>;
  runTexture?(
    pixels: GPUBuffer,
    output: GPUTexture,
    crop: ContentRect,
    changed: TextureUpdate,
    onSubmitted?: () => void,
  ): Promise<void>;
  readonly precision?: RealEsrganPrecision;
  readonly maxInFlight?: number;
  readonly kind?: RealEsrganRunnerKind;
  readonly maxFrameDim?: number;
  readonly maxTexturePixels?: number;
  readonly supportsDenseQueue?: boolean;
  onFramePath?: ((path: string) => void) | null;
}
