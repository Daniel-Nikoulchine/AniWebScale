import {
  REALESRGAN_CLASS_TO_MODEL_FILE,
  REALESRGAN_STATIC_SHAPES,
  realEsrganFp16ModelFileForClass,
  selectRealEsrganModelUrl,
} from '../shared/realesrgan-models';
import { E2E_KNOBS } from '../shared/realesrgan-e2e-knobs.js';

const E2E_MODEL_FILE_STORAGE_KEY = E2E_KNOBS.find(knob => knob.env === 'E2E_MODEL_FILE')?.storage ?? 'e2eModelFile';

export interface RealEsrganModelAssets {
  readonly dynamicUrl: string;
  readonly fp16Url: string | null;
  urlForShape(width: number, height: number): string;
}

export interface RealEsrganModelAssetsOptions {
  resolveUrl: (path: string) => string;
  verifyAsset?: (url: string) => Promise<boolean>;
  readStorageKey?: (key: string) => Promise<unknown>;
  fp16Url?: string | null;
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
    } catch { void 0; }
  }

  const dynamicUrl = options.resolveUrl(`models/realesrgan/${modelFile}`);
  const staticUrls: Record<string, string> = {};
  const verify = options.verifyAsset ?? headVerify;
  await Promise.all(REALESRGAN_STATIC_SHAPES.map(async ({ width, height, file }) => {
    if (modelFile !== baseFile) return;
    const url = options.resolveUrl(`models/realesrgan/${file}`);
    if (await verify(url)) staticUrls[`${width}x${height}`] = url;
  }));

  let fp16Url: string | null = options.fp16Url !== undefined ? options.fp16Url : null;
  if (options.fp16Url === undefined && modelFile === baseFile) {
    const fp16File = realEsrganFp16ModelFileForClass(className);
    const url = options.resolveUrl(`models/realesrgan/${fp16File}`);
    if (await verify(url)) fp16Url = url;
  }

  return {
    dynamicUrl,
    fp16Url,
    urlForShape: (width: number, height: number) =>
      selectRealEsrganModelUrl(dynamicUrl, staticUrls, width, height),
  };
}
