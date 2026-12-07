import type { InferenceSession, Tensor } from 'onnxruntime-web';
import { withRealEsrganCode, REALESRGAN_ERROR_CODES } from '../shared/realesrgan-error-codes';
import type { RealEsrganFrameResult, RealEsrganInferenceRunner } from './realesrgan-runner';

const SESSION_CREATE_TIMEOUT_MS = 30_000;
const SESSION_RUN_TIMEOUT_MS = 30_000;

async function withInferenceTimeout<T>(operation: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(withRealEsrganCode(
          new Error(message), REALESRGAN_ERROR_CODES.PIPELINE_INFER_RETRY,
        )), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

type OrtTensorConstructor = typeof import('onnxruntime-web')['Tensor'];

let ortTensorPromise: Promise<OrtTensorConstructor> | null = null;

function loadOrtTensor(): Promise<OrtTensorConstructor> {
  ortTensorPromise ??= import('onnxruntime-web').then(
    module => module.Tensor,
    error => {
      ortTensorPromise = null;
      throw error;
    },
  );
  return ortTensorPromise;
}

export interface RealEsrganInferenceHost {
  getRunner(): RealEsrganInferenceRunner | null;
  guardInference<T>(task: () => Promise<T>): Promise<T>;
  readonly inferenceWidth: number;
  readonly inferenceHeight: number;
}

export class RealEsrganInferenceCoordinator {
  constructor(
    private readonly host: RealEsrganInferenceHost,
    private readonly getSession: ((width: number, height: number) => Promise<InferenceSession>) | null,
  ) {}

  ensureFallbackSessionFor(width: number, height: number): Promise<InferenceSession> {
    if (!this.getSession) {
      return Promise.reject(new Error('RealESRGAN main-thread fallback session is unavailable.'));
    }
    return withInferenceTimeout(
      this.getSession(width, height),
      SESSION_CREATE_TIMEOUT_MS,
      `RealESRGAN fallback session build timed out after ${SESSION_CREATE_TIMEOUT_MS}ms`,
    );
  }

  ensureFallbackSession(): Promise<InferenceSession> {
    return this.ensureFallbackSessionFor(this.host.inferenceWidth, this.host.inferenceHeight);
  }

  async runWorkerInference(
    modelUrl: string,
    modelUrlFp16: string | null,
    inputRgb: Float32Array,
    width: number,
    height: number,
    targetWidth: number,
    targetHeight: number,
  ): Promise<RealEsrganFrameResult> {
    const runner = this.host.getRunner();
    if (!runner) {
      throw new Error('RealESRGAN runner binding is unavailable.');
    }
    return this.host.guardInference(() => runner.runFrame(
      modelUrl, modelUrlFp16, width, height, inputRgb,
      targetWidth, targetHeight,
    ));
  }

  async runNativeRgbaFrame(
    modelUrl: string,
    rgba: Uint8Array,
    width: number,
    height: number,
    targetWidth: number,
    targetHeight: number,
  ): Promise<RealEsrganFrameResult> {
    const runner = this.host.getRunner();
    if (!runner || typeof runner.runFrameRgba !== 'function') {
      throw new Error('RealESRGAN RGBA runner binding is unavailable.');
    }
    return this.host.guardInference(() => runner.runFrameRgba!(
      modelUrl, width, height, rgba,
      targetWidth, targetHeight,
    ));
  }

  async runSessionInference(tileRgb: Float32Array, tileWidth: number, tileHeight: number): Promise<Float32Array> {
    const fallback = await this.ensureFallbackSessionFor(tileWidth, tileHeight);
    const OrtTensor = await loadOrtTensor();
    const inputName = fallback.inputNames[0] ?? 'input';
    const outputName = fallback.outputNames[0] ?? 'output';
    const input = new OrtTensor('float32', tileRgb, [1, 3, tileHeight, tileWidth]);
    const outputs = await withInferenceTimeout(
      fallback.run({ [inputName]: input as Tensor }),
      SESSION_RUN_TIMEOUT_MS,
      `RealESRGAN session run timed out after ${SESSION_RUN_TIMEOUT_MS}ms`,
    );
    const result = outputs[outputName];
    if (!result) throw new Error('RealESRGAN inference returned no output tensor.');
    return result.data as Float32Array;
  }
}
