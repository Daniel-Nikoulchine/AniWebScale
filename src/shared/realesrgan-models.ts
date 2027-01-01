import assetRegistry from './realesrgan-assets.json';

export const REALESRGAN_CLASS_TO_MODEL_FILE: Record<string, string> = {
  ...assetRegistry.classToModelFile,
};
