import type { TextureUpdate } from '../shared/realesrgan-regions';
import type { ContentRect } from '../shared/realesrgan-letterbox';
import type { RealEsrganPrecision } from '../types';

export interface RealEsrganFramePatch extends ContentRect {
  base: WeakRef<RealEsrganFrameResult>;
  data: Uint8Array<ArrayBuffer>;
}

export interface RealEsrganFrameResult {
  patch?: RealEsrganFramePatch;
  data: Uint8Array<ArrayBuffer>;
  width: number;
  height: number;
  precision?: RealEsrganPrecision;
}

type RealEsrganRunnerKind = 'native' | 'wgpu';

export interface RealEsrganInferenceRunner {
  runFrame(
    width: number,
    height: number,
    data: Float32Array,
    targetWidth?: number,
    targetHeight?: number,
  ): Promise<RealEsrganFrameResult>;
  runFrameRgba?(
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
  destroy?(): void;
}
