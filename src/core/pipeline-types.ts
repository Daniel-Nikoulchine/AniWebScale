import type { Dimensions, RealEsrganCapHeight, RealEsrganPhaseStats } from '../types';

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
  readonly realesrganCapLimit?: RealEsrganCapHeight | null;
  prepare?(): Promise<void>;
  pass(encoder: GPUCommandEncoder): void;
  afterSubmit?(): void;
  getOutputTexture(): GPUTexture;
  getOutputDimensions?(): { width: number; height: number };
  matchesTarget?(targetDimensions: Dimensions): boolean;
  destroy?(): void;
  getPhaseStats?(): RealEsrganPhaseStats | null;
  getSkippedFrames?(): number;
}

export function pipelineAfterSubmit(pipeline: Anime4KPipeline): void {
  pipeline.afterSubmit?.();
}

export function pipelineDestroy(pipeline: Anime4KPipeline): void {
  pipeline.destroy?.();
}

export function pipelineOutputDimensions(
  pipeline: Anime4KPipeline,
): { width: number; height: number } | null {
  return pipeline.getOutputDimensions?.() ?? null;
}

export function pipelinePhaseStats(pipeline: Anime4KPipeline): RealEsrganPhaseStats | null {
  return pipeline.getPhaseStats?.() ?? null;
}

export function pipelineSkippedFrames(pipeline: Anime4KPipeline): number {
  return pipeline.getSkippedFrames?.() ?? 0;
}

export type PipelineConstructor = new (options: {
  device: GPUDevice;
  inputTexture: GPUTexture;
  nativeDimensions?: Dimensions;
  targetDimensions?: Dimensions;
  params?: { [key: string]: unknown } | undefined;
  onDeviceContextLost?: () => void;
  onFatalInferenceFailure?: () => void;
}) => Anime4KPipeline;

export type GeneratedKernelSet = Readonly<Record<string, string>>;
