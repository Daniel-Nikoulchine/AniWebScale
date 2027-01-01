import { createGeneratedPipelineClass } from '../shared/anime4k-pipelines';
import { REALESRGAN_CLASS_TO_MODEL_FILE } from '../shared/realesrgan-models';
import type { RealEsrganInferenceRunner } from './realesrgan-runner-broker';
import type { RealEsrganRunnerBinding } from './realesrgan-pipeline';
import type { GeneratedKernelSet, PipelineConstructor } from './pipeline-types';
import { log } from '../utils/logger';

type ModuleLoader = () => Promise<Record<string, unknown>>;
type ConstructorLoader = (device?: GPUDevice) => Promise<PipelineConstructor>;
type ModelShard = { kernels: GeneratedKernelSet; softOutput?: string };

const vendorLoaders: Record<string, ModuleLoader> = {
  CNNM: () => import(/* webpackChunkName: "anime4k-quality-m-cnn" */ 'anime4k-webgpu/quality-m-cnn'),
  CNNSoftM: () => import(/* webpackChunkName: "anime4k-quality-m-soft" */ 'anime4k-webgpu/quality-m-soft'),
  CNNx2M: () => import(/* webpackChunkName: "anime4k-quality-m-x2" */ 'anime4k-webgpu/quality-m-x2'),
  CNNVL: () => import(/* webpackChunkName: "anime4k-cnn-vl" */ 'anime4k-webgpu/cnn-vl'),
  CNNSoftVL: () => import(/* webpackChunkName: "anime4k-cnn-soft-vl" */ 'anime4k-webgpu/cnn-soft-vl'),
  CNNx2VL: () => import(/* webpackChunkName: "anime4k-cnnx2-vl" */ 'anime4k-webgpu/cnnx2-vl'),
  DenoiseCNNx2VL: () => import(
    /* webpackChunkName: "anime4k-denoise-cnnx2-vl" */ 'anime4k-webgpu/denoise-cnnx2-vl'
  ),
  CNNUL: () => import(/* webpackChunkName: "anime4k-cnn-ul" */ 'anime4k-webgpu/cnn-ul'),
  CNNx2UL: () => import(/* webpackChunkName: "anime4k-cnnx2-ul" */ 'anime4k-webgpu/cnnx2-ul'),
};

function generatedLoader(
  className: 'CNNSoftUL' | 'DenoiseCNNx2M' | 'DenoiseCNNx2UL',
  loadModel: () => Promise<{ default: ModelShard }>,
): ConstructorLoader {
  return async () => {
    const shard = (await loadModel()).default;
    return createGeneratedPipelineClass(className, shard.kernels, shard.softOutput);
  };
}

const localLoaders: Record<string, ConstructorLoader> = {
  ClampHighlights: async () => (await import(/* webpackChunkName: "clamp-highlights" */ './clamp-highlights')).ClampHighlights,
  AutoDownscalePre: async () => (await import(/* webpackChunkName: "auto-downscale-pre" */ './auto-downscale-pre')).AutoDownscalePre,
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
  const constructorCache = new Map<string, PipelineConstructor>();
  let realEsrganModules: Promise<{
    pipeline: typeof import('./realesrgan-pipeline');
    broker: ReturnType<typeof import('./realesrgan-runner-broker').createProductionBroker>;
  }> | null = null;

  function loadRealEsrganModules() {
    realEsrganModules ??= Promise.all([
      import(/* webpackChunkName: "realesrgan-runtime" */ './realesrgan-pipeline'),
      import(/* webpackChunkName: "realesrgan-runtime" */ './realesrgan-runner-broker'),
    ]).then(([pipeline, broker]) => ({
      pipeline,
      broker: broker.createProductionBroker(),
    })).catch(error => {
      realEsrganModules = null;
      throw error;
    });
    return realEsrganModules;
  }

  const realEsrganLoader: ConstructorLoader = async device => {
    const modules = await loadRealEsrganModules();
    let runner: RealEsrganInferenceRunner | null = null;
    try {
      runner = await modules.broker.resolveRunner(device);
    } catch (error) {
      log.warn('[RealESRGAN] runner resolution failed; pipeline runs without a runner', error);
    }
    const binding: RealEsrganRunnerBinding | null = runner
      ? {
        runner,
        onRunnerDead: dead => modules.broker.markRunnerDead(dead),
      }
      : null;
    return modules.pipeline.createRealEsrganPipelineClass(binding);
  };

  const realEsrganLoaders: Record<string, ConstructorLoader> = Object.fromEntries(
    Object.keys(REALESRGAN_CLASS_TO_MODEL_FILE).map(className => [className, realEsrganLoader]),
  );

  return async function loadPipelineConstructor(className: string, device?: GPUDevice): Promise<PipelineConstructor | null> {
    const loadRealEsrgan = realEsrganLoaders[className];
    if (loadRealEsrgan) return loadRealEsrgan(device);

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
