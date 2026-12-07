import assetRegistry from './realesrgan-assets.json';

export const REALESRGAN_CLASS_TO_MODEL_FILE: Record<string, string> = {
  ...assetRegistry.classToModelFile,
};

export const REALESRGAN_CLASS_TO_FP16_MODEL_FILE: Record<string, string> = {
  ...assetRegistry.classToFp16ModelFile,
};

export const REALESRGAN_CLASS_TO_INT8_MODEL_FILE: Record<string, string> = {
  ...assetRegistry.classToInt8ModelFile,
};

export interface RealEsrganStaticShape {
  width: number;
  height: number;
  file: string;
}

export const REALESRGAN_STATIC_SHAPES: ReadonlyArray<RealEsrganStaticShape> =
  assetRegistry.staticShapes.map(shape => ({ ...shape }));

export function realEsrganStaticModelFileForShape(width: number, height: number): string | null {
  const hit = REALESRGAN_STATIC_SHAPES.find(shape => shape.width === width && shape.height === height);
  return hit ? hit.file : null;
}

export function selectRealEsrganModelUrl(
  modelUrl: string,
  staticUrls: Readonly<Record<string, string>>,
  width: number,
  height: number,
): string {
  return staticUrls[`${width}x${height}`] ?? modelUrl;
}

export const REALESRGAN_PIXELS_WASM_CHUNK = 'chunks/pixels.wasm';

export function realEsrganInt8ModelFileForClass(className: string): string {
  const file = REALESRGAN_CLASS_TO_INT8_MODEL_FILE[className];
  if (!file) throw new Error(`Unknown RealESRGAN INT8 pipeline class: ${className}`);
  return file;
}

export function realEsrganFp16ModelFileForClass(className: string): string {
  const file = REALESRGAN_CLASS_TO_FP16_MODEL_FILE[className];
  if (!file) throw new Error(`Unknown RealESRGAN FP16 pipeline class: ${className}`);
  return file;
}

export function realEsrganModelFileForClass(className: string): string {
  const file = REALESRGAN_CLASS_TO_MODEL_FILE[className];
  if (!file) throw new Error(`Unknown RealESRGAN pipeline class: ${className}`);
  return file;
}
