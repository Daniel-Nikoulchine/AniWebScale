import { REALESRGAN_CLASS_TO_MODEL_FILE } from '../shared/realesrgan-models';

export interface RealEsrganModelAssets {
  readonly dynamicUrl: string;
}

interface RealEsrganModelAssetsOptions {
  resolveUrl: (path: string) => string;
}

export function loadRealEsrganModelAssets(
  className: string,
  options: RealEsrganModelAssetsOptions,
): RealEsrganModelAssets {
  const baseFile = REALESRGAN_CLASS_TO_MODEL_FILE[className];
  if (!baseFile) throw new Error(`Unknown RealESRGAN pipeline class: ${className}`);
  return { dynamicUrl: options.resolveUrl(`models/realesrgan/${baseFile}`) };
}
