import type { RealEsrganPrecision } from '../types';

export interface RealEsrganFrameResult {
  data: Uint8Array<ArrayBuffer>;
  width: number;
  height: number;
  precision?: RealEsrganPrecision;
}

export type RealEsrganRunnerKind = 'worker' | 'native';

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
  readonly maxInFlight?: number;
  readonly supportsTargetDownscale?: boolean;
  readonly kind?: RealEsrganRunnerKind;
  readonly maxFrameDim?: number;
  onFramePath?: ((path: string) => void) | null;
}
