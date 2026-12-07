import type { InferenceSession } from 'onnxruntime-web';
import type { RealEsrganPrecision } from '../types';
import {
  realEsrganFp16ModelFileForClass,
  realEsrganInt8ModelFileForClass,
  realEsrganModelFileForClass,
  realEsrganStaticModelFileForShape,
} from '../shared/realesrgan-models';
import { formatRealEsrganError, REALESRGAN_ERROR_CODES, withRealEsrganCode } from '../shared/realesrgan-error-codes';
import { buildFreeDimensionOverrides } from '../shared/realesrgan-ort-shape-pinning.js';

const SESSION_CREATE_TIMEOUT_MS = 30_000;

export type ModelUrlResolver = (fileName: string) => string;
export type ModelAssetExists = (fileName: string) => Promise<boolean>;

export interface RealEsrganExecutionConfig {
  preferFloat16: boolean;
  preferInt8: boolean;
}

export interface RealEsrganThreadingConfig {
  numThreads: number;
}

export interface RealEsrganSessionConfig {
  resolveModelUrl: ModelUrlResolver;
  modelAssetExists?: ModelAssetExists;
  threading: RealEsrganThreadingConfig;
  execution: RealEsrganExecutionConfig;
}


export interface CascadeLevel {
  numThreads: number;
  executionProviders: ReadonlyArray<'webgpu' | 'wasm'>;
}

function isInitWasmPoisoned(message: string): boolean {
  return /previous call to 'initWasm\(\)' failed/i.test(message);
}

export function buildCascadeLevels(numThreads: number): CascadeLevel[] {
  const webgpu: ReadonlyArray<'webgpu' | 'wasm'> = ['webgpu', 'wasm'];
  const wasmOnly: ReadonlyArray<'webgpu' | 'wasm'> = ['wasm'];
  const candidates: CascadeLevel[] = [
    { numThreads, executionProviders: webgpu },
    { numThreads: 1, executionProviders: webgpu },
    { numThreads, executionProviders: wasmOnly },
    { numThreads: 1, executionProviders: wasmOnly },
  ];
  const levels: CascadeLevel[] = [];
  for (const level of candidates) {
    const key = `${level.numThreads}|${level.executionProviders.join(',')}`;
    if (!levels.some(existing =>
      `${existing.numThreads}|${existing.executionProviders.join(',')}` === key)) {
      levels.push(level);
    }
  }
  return levels;
}

export class RealEsrganSessionFactory {
  private readonly sessionCache = new Map<string, Promise<InferenceSession>>();
  private workingLevelIndex: number | null = null;
  public readonly execution: RealEsrganExecutionConfig;

  constructor(private readonly config: RealEsrganSessionConfig) {
    this.execution = config.execution;
  }

  createSession(className: string, width: number, height: number, precision?: RealEsrganPrecision): Promise<InferenceSession> {
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
      return Promise.reject(new Error(`RealESRGAN session needs positive integer dims, got ${String(width)}x${String(height)}.`));
    }
    const effective: RealEsrganPrecision = precision
      ?? (this.config.execution.preferInt8 ? 'int8' : this.config.execution.preferFloat16 ? 'fp16' : 'fp32');
    const cacheKey = `${className}_${width}x${height}_${effective}`;
    const cached = this.sessionCache.get(cacheKey);
    if (cached) return cached;

    let timedOut = false;
    const timeoutError = withRealEsrganCode(
      new Error(`RealESRGAN fallback session build timed out after ${SESSION_CREATE_TIMEOUT_MS}ms`),
      REALESRGAN_ERROR_CODES.PIPELINE_INFER_RETRY,
    );
    let timer: ReturnType<typeof setTimeout>;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(timeoutError);
      }, SESSION_CREATE_TIMEOUT_MS);
    });
    const operation = (async () => {
      const fp32FileName = realEsrganModelFileForClass(className);
      const fp16FileName = realEsrganFp16ModelFileForClass(className);
      const int8FileName = realEsrganInt8ModelFileForClass(className);
      const assetExists = this.config.modelAssetExists;
      const useInt8 = effective === 'int8' && assetExists
        ? await assetExists(int8FileName)
        : false;
      const useFloat16 = !useInt8 && effective === 'fp16' && assetExists
        ? await assetExists(fp16FileName)
        : false;
      let fileName = useInt8 ? int8FileName : useFloat16 ? fp16FileName : fp32FileName;
      if (fileName === fp32FileName && assetExists) {
        const staticFile = realEsrganStaticModelFileForShape(width, height);
        if (staticFile && await assetExists(staticFile)) fileName = staticFile;
      }
      const modelUrl = this.config.resolveModelUrl(fileName);
      if (timedOut) throw timeoutError;
      const ort = await import('onnxruntime-web');

      if (timedOut) throw timeoutError;

      const crossOriginIsolated = (globalThis as { crossOriginIsolated?: boolean })
        .crossOriginIsolated === true;
      const sharedArrayBuffer = typeof SharedArrayBuffer !== 'undefined';
      console.log(
        '[RealESRGAN] session create: model=%s crossOriginIsolated=%s sharedArrayBuffer=%s',
        fileName, crossOriginIsolated, sharedArrayBuffer,
      );

      const levels = buildCascadeLevels(this.config.threading.numThreads);
      const start = this.workingLevelIndex === null
        ? 0
        : Math.min(this.workingLevelIndex, levels.length - 1);
      let lastError: unknown = null;
      for (let index = start; index < levels.length; index += 1) {
        const level = levels[index];
        if (level.numThreads > 1 && !sharedArrayBuffer) {
          console.warn(
            '[RealESRGAN] skip level %d (numThreads=%d): SharedArrayBuffer unavailable',
            index, level.numThreads,
          );
          continue;
        }
        ort.env.wasm.numThreads = level.numThreads;
        console.log(
          '[RealESRGAN] try level %d: numThreads=%d EPs=%s',
          index, level.numThreads, level.executionProviders.join(','),
        );
        try {
          const freeDimensionOverrides = buildFreeDimensionOverrides({
            batchSize: 1,
            height,
            width,
            outHeight: height * 4,
            outWidth: width * 4,
          });
          const session = await ort.InferenceSession.create(modelUrl, {
            executionProviders: level.executionProviders,
            graphOptimizationLevel: 'all',
            freeDimensionOverrides,
          });
          if (timedOut) {
            await session.release();
            throw timeoutError;
          }
          this.workingLevelIndex = index;
          console.log('[RealESRGAN] session created at level %d', index);
          return session;
        } catch (error) {
          if (timedOut) throw timeoutError;
          lastError = error;
          const message = error instanceof Error ? error.message : String(error);
          console.warn('[RealESRGAN] level %d failed: %s', index, message);
          if (isInitWasmPoisoned(message)) {
            console.error(
              formatRealEsrganError(REALESRGAN_ERROR_CODES.SESSION_CREATE_FAILED,
                `initWasm() poisoned on cascade level ${index}; remaining levels skipped ` +
                '(see the warning above for the underlying cause).'),
            );
            break;
          }
        }
      }
      const finalMessage = lastError instanceof Error
        ? lastError.message
        : 'RealESRGAN session creation failed on every fallback level.';
      throw withRealEsrganCode(
        new Error(formatRealEsrganError(REALESRGAN_ERROR_CODES.SESSION_CREATE_FAILED, finalMessage)),
        REALESRGAN_ERROR_CODES.SESSION_CREATE_FAILED,
      );
    })();

    const promise = Promise.race([operation, deadline]).finally(() => clearTimeout(timer));
    void promise.catch(() => {
      if (this.sessionCache.get(cacheKey) === promise) this.sessionCache.delete(cacheKey);
    });
    this.sessionCache.set(cacheKey, promise);
    return promise;
  }
}
