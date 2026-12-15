import { createGeneratedPipelineClass } from '../shared/anime4k-pipelines';
import { REALESRGAN_CLASS_TO_MODEL_FILE } from '../shared/realesrgan-models';
import { startPixelsWasmLoad } from '../shared/pixels-wasm';
import { createRealEsrganPipelineClass } from './realesrgan-pipeline';
import { createProductionBroker, type RealEsrganInferenceRunner } from './realesrgan-runner-broker';
import { loadRealEsrganModelAssets, type RealEsrganModelAssets } from './realesrgan-model-assets';
import type { RealEsrganRunnerBinding } from './realesrgan-pipeline';
import type { GeneratedKernelSet, PipelineConstructor } from './pipeline-types';
import { log } from '../utils/logger';

type ModuleLoader = () => Promise<Record<string, unknown>>;
type ConstructorLoader = (device?: GPUDevice) => Promise<PipelineConstructor>;

const vendorLoaders: Record<string, ModuleLoader> = {
  CNNM: () => import('anime4k-webgpu/quality-m'),
  CNNSoftM: () => import('anime4k-webgpu/quality-m'),
  CNNx2M: () => import('anime4k-webgpu/quality-m'),
  CNNVL: () => import('anime4k-webgpu/quality-vl'),
  CNNSoftVL: () => import('anime4k-webgpu/quality-vl'),
  CNNx2VL: () => import('anime4k-webgpu/quality-vl'),
  DenoiseCNNx2VL: () => import(
    'anime4k-webgpu/quality-vl'
  ),
  CNNUL: () => import('anime4k-webgpu/quality-ul'),
  CNNx2UL: () => import('anime4k-webgpu/quality-ul'),
};

function generatedLoader(
  className: 'CNNSoftUL' | 'DenoiseCNNx2M' | 'DenoiseCNNx2UL',
  loadModel: () => Promise<{ default: GeneratedKernelSet }>,
): ConstructorLoader {
  return async () => createGeneratedPipelineClass(className, (await loadModel()).default);
}

const localLoaders: Record<string, ConstructorLoader> = {
  ClampHighlights: async () => (await import('./clamp-highlights')).ClampHighlights,
  AutoDownscalePre: async () => (await import('./auto-downscale-pre')).AutoDownscalePre,
  CNNSoftUL: generatedLoader('CNNSoftUL', () => import(
    'anime4k-model/cnn-soft-ul'
  )),
  DenoiseCNNx2M: generatedLoader('DenoiseCNNx2M', () => import(
    'anime4k-model/denoise-cnn-x2-m'
  )),
  DenoiseCNNx2UL: generatedLoader('DenoiseCNNx2UL', () => import(
    'anime4k-model/denoise-cnn-x2-ul'
  )),
};

type PipelineLoader = (className: string, device?: GPUDevice) => Promise<PipelineConstructor | null>;

function createPipelineLoader(): PipelineLoader {
  const broker = createProductionBroker();
  const modelAssetsCache = new Map<string, Promise<RealEsrganModelAssets>>();
  const constructorCache = new Map<string, PipelineConstructor>();

  function realEsrganLoader(className: string): ConstructorLoader {
    return async device => {
      void startPixelsWasmLoad();
      let assets: RealEsrganModelAssets | null = null;
      try {
        let modelAssets = modelAssetsCache.get(className);
        if (!modelAssets) {
          modelAssets = Promise.resolve().then(() => loadRealEsrganModelAssets(className, {
            resolveUrl: path => chrome.runtime.getURL(path),
          }));
          void modelAssets.catch(() => modelAssetsCache.delete(className));
          modelAssetsCache.set(className, modelAssets);
        }
        assets = await modelAssets;
      } catch (error) {
        log.warn('[RealESRGAN] model assets unavailable; pipeline runs without a runner', error);
      }
      let runner: RealEsrganInferenceRunner | null = null;
      if (assets) {
        try {
          runner = await broker.resolveRunner(device);
        } catch (error) {
          log.warn('[RealESRGAN] runner resolution failed; pipeline runs without a runner', error);
        }
      }
      const binding: RealEsrganRunnerBinding | null = runner && assets
        ? {
          runner,
          modelAssets: assets,
          onRunnerDead: dead => broker.markRunnerDead(dead),
        }
        : null;
      return createRealEsrganPipelineClass(binding);
    };
  }

  const realEsrganLoaders: Record<string, ConstructorLoader> = Object.fromEntries(
    Object.keys(REALESRGAN_CLASS_TO_MODEL_FILE).map(className => [className, realEsrganLoader(className)]),
  );

  return async function loadPipelineConstructor(className: string, device?: GPUDevice): Promise<PipelineConstructor | null> {
    const realEsrganLoader = realEsrganLoaders[className];
    if (realEsrganLoader) return realEsrganLoader(device);

    const cached = constructorCache.get(className);
    if (cached) return cached;

    const localLoader = localLoaders[className];
    const Constructor = localLoader
      ? await localLoader()
      : await loadVendorConstructor(className);
    if (Constructor) constructorCache.set(className, Constructor);
    return Constructor;
  };
}

export const loadPipelineConstructor: PipelineLoader = createPipelineLoader();

async function loadVendorConstructor(className: string): Promise<PipelineConstructor | null> {
  const loadModule = vendorLoaders[className];
  if (!loadModule) return null;
  const module = await loadModule();
  return module[className] as PipelineConstructor | undefined ?? null;
}
