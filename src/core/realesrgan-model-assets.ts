import { log } from '../utils/logger';
import {
  REALESRGAN_CLASS_TO_MODEL_FILE,
  REALESRGAN_STATIC_SHAPES,
  realEsrganFp16ModelFileForClass,
  selectRealEsrganModelUrl,
} from '../shared/realesrgan-models';
import { E2E_KNOBS } from '../shared/realesrgan-e2e-knobs';

const E2E_MODEL_FILE_STORAGE_KEY = E2E_KNOBS.find(knob => knob.env === 'E2E_MODEL_FILE')?.storage ?? 'e2eModelFile';

export interface RealEsrganModelAssets {
  readonly dynamicUrl: string;
  urlForShape(width: number, height: number): string;
  fp16UrlForShape(width: number, height: number): string | null;
}

interface RealEsrganModelAssetsOptions {
  resolveUrl: (path: string) => string;
  verifyAsset?: (url: string) => Promise<boolean>;
  readStorageKey?: (key: string) => Promise<unknown>;
}

async function headVerify(url: string): Promise<boolean> {
  try {
    const response = await fetch(url, { method: 'HEAD' });
    return response.ok;
  } catch {
    return false;
  }
}

export async function loadRealEsrganModelAssets(
  className: string,
  options: RealEsrganModelAssetsOptions,
): Promise<RealEsrganModelAssets> {
  const baseFile = REALESRGAN_CLASS_TO_MODEL_FILE[className];
  if (!baseFile) throw new Error(`Unknown RealESRGAN pipeline class: ${className}`);

  let modelFile = baseFile;
  const readStorageKey = options.readStorageKey;
  if (typeof __ANIME4K_E2E__ !== 'undefined' && __ANIME4K_E2E__ && readStorageKey) {
    try {
      const stored = await readStorageKey(E2E_MODEL_FILE_STORAGE_KEY);
      if (typeof stored === 'string' && stored) modelFile = stored;
    } catch (error) { log.debug('[RealESRGAN] E2E model-file override read failed', error); }
  }

  const dynamicUrl = options.resolveUrl(`models/realesrgan/${modelFile}`);
  const staticUrls: Record<string, string> = {};
  const verify = options.verifyAsset ?? headVerify;
  await Promise.all(REALESRGAN_STATIC_SHAPES.map(async ({ width, height, file }) => {
    if (modelFile !== baseFile) return;
    const url = options.resolveUrl(`models/realesrgan/${file}`);
    if (await verify(url)) staticUrls[`${width}x${height}`] = url;
  }));

  const fp16File = modelFile === baseFile ? realEsrganFp16ModelFileForClass(className) : null;
  const fp16Url = fp16File ? options.resolveUrl(`models/realesrgan/${fp16File}`) : null;
  return {
    dynamicUrl,
    urlForShape: (width: number, height: number) =>
      selectRealEsrganModelUrl(dynamicUrl, staticUrls, width, height),
    fp16UrlForShape: (width: number, height: number) =>
      (fp16Url !== null && selectRealEsrganModelUrl(dynamicUrl, staticUrls, width, height) === dynamicUrl
        ? fp16Url
        : null),
  };
}
