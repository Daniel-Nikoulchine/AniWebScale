import { createGeneratedPipelineClass } from '../shared/generated-pipelines';
import { REALESRGAN_CLASS_TO_MODEL_FILE } from '../shared/realesrgan-models';
import { createRealEsrganPipelineClass } from './realesrgan-pipeline';
import { setupRealEsrganBrowserRuntime } from './realesrgan-browser-setup';
import { createProductionBroker, type RealEsrganInferenceRunner } from './realesrgan-runner-broker';
import { loadRealEsrganModelAssets, type RealEsrganModelAssets } from './realesrgan-model-assets';
import type { RealEsrganRunnerBinding } from './realesrgan-pipeline';
import type { GeneratedKernelSet, PipelineConstructor } from './pipeline-types';
import type { InferenceSession } from 'onnxruntime-web';

type ModuleLoader = () => Promise<Record<string, unknown>>;
type ConstructorLoader = () => Promise<PipelineConstructor>;

const vendorLoaders: Record<string, ModuleLoader> = {
  ClampHighlights: () => import(
    'anime4k-webgpu/common'
  ),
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

export interface PipelineLoaderDeps {
  broker: ReturnType<typeof createProductionBroker>;
  modelAssetsCache: Map<string, Promise<RealEsrganModelAssets>>;
  constructorCache: Map<string, PipelineConstructor>;
  setupRuntime: typeof setupRealEsrganBrowserRuntime;
}

export type PipelineLoader = (className: string) => Promise<PipelineConstructor | null>;

export function createPipelineLoader(overrides: Partial<PipelineLoaderDeps> = {}): PipelineLoader {
  const broker = overrides.broker ?? createProductionBroker();
  const modelAssetsCache = overrides.modelAssetsCache ?? new Map<string, Promise<RealEsrganModelAssets>>();
  const constructorCache = overrides.constructorCache ?? new Map<string, PipelineConstructor>();
  const setupRuntime = overrides.setupRuntime ?? setupRealEsrganBrowserRuntime;

  function realEsrganLoader(className: string): ConstructorLoader {
    return async () => {
      let sessionFactory: Awaited<ReturnType<typeof setupRealEsrganBrowserRuntime>> | null = null;
      try {
        sessionFactory = await setupRuntime();
      } catch (error) {
        console.warn('[RealESRGAN] browser runtime setup failed; pipeline degrades to prime + fallback chain', error);
      }
      let assets: RealEsrganModelAssets | null = null;
      if (sessionFactory) {
        try {
          let modelAssets = modelAssetsCache.get(className);
          if (!modelAssets) {
            modelAssets = loadRealEsrganModelAssets(className, {
              resolveUrl: path => chrome.runtime.getURL(path),
              readStorageKey: async (key: string) => {
                const stored = await chrome.storage.local.get(key) as Record<string, unknown>;
                return stored[key];
              },
            });
            void modelAssets.catch(() => modelAssetsCache.delete(className));
            modelAssetsCache.set(className, modelAssets);
          }
          assets = await modelAssets;
        } catch (error) {
          console.warn('[RealESRGAN] model assets unavailable; pipeline degrades to the session path', error);
        }
      }
      let runner: RealEsrganInferenceRunner | null = null;
      if (assets) {
        try {
          runner = await broker.resolveRunner();
        } catch (error) {
          console.warn('[RealESRGAN] runner resolution failed; pipeline degrades to the session path', error);
        }
      }
      const binding: RealEsrganRunnerBinding | null = runner && assets
        ? {
          runner,
          modelAssets: assets,
          onRunnerDead: dead => broker.markRunnerDead(dead),
        }
        : null;
      const getSession = sessionFactory
        ? (width: number, height: number): Promise<InferenceSession> =>
          sessionFactory.createSession(className, width, height)
        : null;
      return createRealEsrganPipelineClass(binding, getSession, sessionFactory?.execution ?? null);
    };
  }

  const realEsrganLoaders: Record<string, ConstructorLoader> = Object.fromEntries(
    Object.keys(REALESRGAN_CLASS_TO_MODEL_FILE).map(className => [className, realEsrganLoader(className)]),
  );

  return async function loadPipelineConstructor(className: string): Promise<PipelineConstructor | null> {
    const realEsrganLoader = realEsrganLoaders[className];
    if (realEsrganLoader) return realEsrganLoader();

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
