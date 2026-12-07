import type { Dimensions, RealEsrganPhaseStats } from '../types';

export type PipelineGpuDevice = Pick<
  GPUDevice,
  | 'createBindGroup'
  | 'createBindGroupLayout'
  | 'createBuffer'
  | 'createComputePipeline'
  | 'createPipelineLayout'
  | 'createRenderPipeline'
  | 'createSampler'
  | 'createShaderModule'
  | 'createTexture'
  | 'popErrorScope'
  | 'pushErrorScope'
> & {
  readonly queue: Pick<GPUQueue, 'writeTexture' | 'writeBuffer' | 'onSubmittedWorkDone' | 'submit'>;
};

export interface Anime4KPipeline {
  pass(encoder: GPUCommandEncoder): void;
  afterSubmit?(): void;
  getOutputTexture(): GPUTexture;
  getOutputDimensions?(): { width: number; height: number };
  destroy?(): void;
  getPhaseStats?(): RealEsrganPhaseStats | null;
  getSkippedFrames?(): number;
  readonly capabilities?: Anime4KPipelineCapabilities;
}

export interface Anime4KPipelineCapabilities {
  afterSubmit?: boolean;
  outputDimensions?: boolean;
  phaseStats?: boolean;
  skippedFrames?: boolean;
}

function declaresCapability(
  pipeline: Anime4KPipeline,
  key: keyof Anime4KPipelineCapabilities,
): boolean {
  const declared = pipeline.capabilities?.[key];
  if (declared !== undefined) return declared;
  switch (key) {
    case 'afterSubmit': return typeof pipeline.afterSubmit === 'function';
    case 'outputDimensions': return typeof pipeline.getOutputDimensions === 'function';
    case 'phaseStats': return typeof pipeline.getPhaseStats === 'function';
    case 'skippedFrames': return typeof pipeline.getSkippedFrames === 'function';
  }
}

export function pipelineAfterSubmit(pipeline: Anime4KPipeline): void {
  if (declaresCapability(pipeline, 'afterSubmit')) pipeline.afterSubmit?.();
}

export function pipelineDestroy(pipeline: Anime4KPipeline): void {
  pipeline.destroy?.();
}

export function pipelineOutputDimensions(
  pipeline: Anime4KPipeline,
): { width: number; height: number } | null {
  if (!declaresCapability(pipeline, 'outputDimensions')) return null;
  return pipeline.getOutputDimensions?.() ?? null;
}

export function pipelinePhaseStats(pipeline: Anime4KPipeline): RealEsrganPhaseStats | null {
  if (!declaresCapability(pipeline, 'phaseStats')) return null;
  return pipeline.getPhaseStats?.() ?? null;
}

export function pipelineSkippedFrames(pipeline: Anime4KPipeline): number {
  if (!declaresCapability(pipeline, 'skippedFrames')) return 0;
  return pipeline.getSkippedFrames?.() ?? 0;
}

export type PipelineConstructor = new (options: {
  device: GPUDevice;
  inputTexture: GPUTexture;
  nativeDimensions?: Dimensions;
  targetDimensions?: Dimensions;
  params?: { [key: string]: unknown };
  onDeviceContextLost?: () => void;
  onFatalInferenceFailure?: () => void;
}) => Anime4KPipeline;

export type GeneratedKernelSet = Readonly<Record<string, string>>;
