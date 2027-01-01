import {
  expandSingleDepthConvShader,
  foldShaderIntoOrigin,
  fuseConvShaders,
  optimizeConvShader,
  convGroupBase,
} from './conv-fusion';
import {
  clampTextureLoadCoordinates,
  preserveAnime4KIntermediateRange,
  stripOutOfBoundsGuard,
} from './scan';

interface VendorShaderPolicy {
  fuseConvShaders: typeof fuseConvShaders;
  optimizeConvShader: typeof optimizeConvShader;
  expandSingleDepthConvShader: typeof expandSingleDepthConvShader;
  foldShaderIntoOrigin: typeof foldShaderIntoOrigin;
  convGroupBase: typeof convGroupBase;
  stripOutOfBoundsGuard: typeof stripOutOfBoundsGuard;
  dispatchCompute: typeof dispatchAnime4KCompute;
  flushCompute: typeof flushCompute;
}

const computeBatches = new WeakMap<GPUCommandEncoder, GPUComputePassEncoder | null>();

function flushCompute(encoder: GPUCommandEncoder): void {
  const pass = computeBatches.get(encoder);
  if (!pass) return;
  pass.end();
  computeBatches.set(encoder, null);
}

export function encodeAnime4KPass(
  pipeline: { pass(encoder: GPUCommandEncoder): void },
  encoder: GPUCommandEncoder,
  keepOpen = false,
): void {
  if (!computeBatches.has(encoder)) computeBatches.set(encoder, null);
  try {
    pipeline.pass(encoder);
  } finally {
    if (!keepOpen) {
      flushCompute(encoder);
      computeBatches.delete(encoder);
    }
  }
}

export function flushAnime4KPasses(encoder: GPUCommandEncoder): void {
  flushCompute(encoder);
  computeBatches.delete(encoder);
}

export function dispatchAnime4KCompute(
  encoder: GPUCommandEncoder,
  pipeline: GPUComputePipeline,
  group: GPUBindGroup,
  width: number,
  height: number,
): void {
  const batch = computeBatches.get(encoder);
  const pass = batch ?? encoder.beginComputePass();
  if (batch !== undefined) computeBatches.set(encoder, pass);
  pass.setPipeline(pipeline);
  pass.setBindGroup(0, group);
  pass.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(height / 8));
  if (batch === undefined) pass.end();
}

interface VendorCoreState {
  byDevice: WeakMap<GPUDevice, Array<{ prepare(): Promise<void> }>>;
  producerByTexture: WeakMap<object, unknown>;
  shaderPolicy?: VendorShaderPolicy;
}

const vendorCoreKey = Symbol.for('aniwebscale.core.v1');
const scope = globalThis as unknown as { [symbol: symbol]: VendorCoreState | undefined };

export function anime4kDeviceHasShaderF16(device: GPUDevice): boolean {
  return device.features?.has?.('shader-f16') ?? false;
}

export function discardPendingAnime4KConvs(device: GPUDevice): void {
  scope[vendorCoreKey]?.byDevice.delete(device);
}

export async function prepareAnime4KConvs(device: GPUDevice): Promise<void> {
  const queue = scope[vendorCoreKey]?.byDevice.get(device);
  if (!queue?.length || typeof device.createComputePipelineAsync !== 'function') return;
  const preparation = queue.map(conv => conv.prepare());
  queue.length = 0;
  await Promise.all(preparation);
}

export class Anime4KComputePipeline {
  private pipeline?: GPUComputePipeline;

  constructor(
    private readonly device: GPUDevice,
    private readonly descriptor: GPUComputePipelineDescriptor,
  ) {}

  get(): GPUComputePipeline {
    return this.pipeline ??= this.device.createComputePipeline(this.descriptor);
  }

  async prepare(): Promise<void> {
    if (!this.pipeline && typeof this.device.createComputePipelineAsync === 'function') {
      this.pipeline = await this.device.createComputePipelineAsync(this.descriptor);
    }
  }
}

function installVendorShaderPolicy(): void {
  const state = scope[vendorCoreKey] ?? (scope[vendorCoreKey] = {
    byDevice: new WeakMap(),
    producerByTexture: new WeakMap(),
  });
  state.shaderPolicy = {
    fuseConvShaders,
    optimizeConvShader,
    expandSingleDepthConvShader,
    foldShaderIntoOrigin,
    convGroupBase,
    stripOutOfBoundsGuard,
    dispatchCompute: dispatchAnime4KCompute,
    flushCompute,
    };
}

export function createAnime4KShaderDevice(
  device: GPUDevice,
  onTextureCreated?: (texture: GPUTexture) => void,
): GPUDevice {
  const createShaderModule = device.createShaderModule.bind(device);
  const createTexture = device.createTexture.bind(device);
  const createComputePipeline = typeof device.createComputePipeline === 'function'
    ? device.createComputePipeline.bind(device)
    : null;
  const createComputePipelineAsync = typeof device.createComputePipelineAsync === 'function'
    ? device.createComputePipelineAsync.bind(device)
    : null;
  const shaderModules = new Map<string, GPUShaderModule>();
  const bindGroupLayouts = new Map<string, GPUBindGroupLayout>();
  const pipelineLayouts = new WeakMap<GPUBindGroupLayout, GPUPipelineLayout>();
  const computePipelines = new Map<string, GPUComputePipeline>();
  const pendingComputePipelines = new Map<string, Promise<GPUComputePipeline>>();
  const objectIds = new WeakMap<object, number>();
  let nextObjectId = 1;
  const objectKey = (value: object | null | undefined): string => {
    if (value === null || value === undefined) return 'none';
    const existing = objectIds.get(value);
    if (existing !== undefined) return String(existing);
    const id = nextObjectId;
    nextObjectId += 1;
    objectIds.set(value, id);
    return String(id);
  };
  const computePipelineKey = (descriptor: GPUComputePipelineDescriptor): string | null => {
    const compute = descriptor.compute;
    if (!compute?.module) return null;
    const constants = compute.constants
      ? JSON.stringify(Object.entries(compute.constants).sort(([left], [right]) => left.localeCompare(right)))
      : '';
    return `${objectKey(compute.module)}|${descriptor.layout === 'auto' ? 'auto' : objectKey(descriptor.layout)}|${compute.entryPoint}|${constants}`;
  };
  installVendorShaderPolicy();
  return new Proxy(device, {
    get(target, property) {
      if (property === 'createShaderModule') {
        return (descriptor: GPUShaderModuleDescriptor): GPUShaderModule => {
          const cached = shaderModules.get(descriptor.code);
          if (cached && !descriptor.compilationHints) return cached;
          const module = createShaderModule({
            ...descriptor,
            code: stripOutOfBoundsGuard(preserveAnime4KIntermediateRange(clampTextureLoadCoordinates(descriptor.code))),
          });
          objectKey(module);
          if (!descriptor.compilationHints) shaderModules.set(descriptor.code, module);
          return module;
        };
      }
      if ((property === 'createComputePipeline' && createComputePipeline !== null)
        || (property === 'createComputePipelineAsync' && createComputePipelineAsync !== null)) {
        return (descriptor: GPUComputePipelineDescriptor): GPUComputePipeline | Promise<GPUComputePipeline> => {
          const key = computePipelineKey(descriptor);
          if (key === null) {
            if (property === 'createComputePipeline') return createComputePipeline!(descriptor);
            return createComputePipelineAsync!(descriptor);
          }
          const cached = computePipelines.get(key);
          if (cached) {
            return property === 'createComputePipeline' ? cached : Promise.resolve(cached);
          }
          if (property === 'createComputePipeline') {
            const pipeline = createComputePipeline!(descriptor);
            computePipelines.set(key, pipeline);
            return pipeline;
          }
          const pending = pendingComputePipelines.get(key);
          if (pending) return pending;
          const created = createComputePipelineAsync!(descriptor);
          const promise = created.then(pipeline => {
            computePipelines.set(key, pipeline);
            pendingComputePipelines.delete(key);
            return pipeline;
          }, error => {
            pendingComputePipelines.delete(key);
            throw error;
          });
          pendingComputePipelines.set(key, promise);
          return promise;
        };
      }
      if (property === 'createBindGroupLayout') {
        return (descriptor: GPUBindGroupLayoutDescriptor): GPUBindGroupLayout => {
          if (!Array.isArray(descriptor.entries)) return target.createBindGroupLayout(descriptor);
          const key = JSON.stringify(descriptor.entries);
          const cached = bindGroupLayouts.get(key);
          if (cached) return cached;
          const layout = target.createBindGroupLayout(descriptor);
          bindGroupLayouts.set(key, layout);
          return layout;
        };
      }
      if (property === 'createPipelineLayout') {
        return (descriptor: GPUPipelineLayoutDescriptor): GPUPipelineLayout => {
          const layouts = descriptor.bindGroupLayouts;
          if (descriptor.immediateSize || !Array.isArray(layouts) || layouts.length !== 1 || !layouts[0]) {
            return target.createPipelineLayout(descriptor);
          }
          const cached = pipelineLayouts.get(layouts[0]);
          if (cached) return cached;
          const layout = target.createPipelineLayout(descriptor);
          pipelineLayouts.set(layouts[0], layout);
          return layout;
        };
      }
      if (property === 'createTexture') {
        return (descriptor: GPUTextureDescriptor): GPUTexture => {
          const texture = createTexture({
            ...descriptor,
            usage: descriptor.usage | GPUTextureUsage.COPY_SRC,
          });
          onTextureCreated?.(texture);
          return texture;
        };
      }
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === 'function' ? value.bind(target) as unknown : value;
    },
  });
}
