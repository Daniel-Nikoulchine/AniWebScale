import assetRegistry from './realesrgan-assets.json';

export const REALESRGAN_CLASS_TO_MODEL_FILE: Record<string, string> = {
  ...assetRegistry.classToModelFile,
};

export const REALESRGAN_PIXELS_WASM_CHUNK = 'chunks/pixels.wasm';

export function realEsrganModelFileForClass(className: string): string {
  const file = REALESRGAN_CLASS_TO_MODEL_FILE[className];
  if (!file) throw new Error(`Unknown RealESRGAN pipeline class: ${className}`);
  return file;
}
