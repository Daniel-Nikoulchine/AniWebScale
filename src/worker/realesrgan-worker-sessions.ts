import type { InferenceSession, Tensor } from 'onnxruntime-web';
import { buildFreeDimensionOverrides } from '../shared/realesrgan-ort-shape-pinning';
import { WORKER_REPLY_ERROR_CODES } from '../shared/realesrgan-worker-protocol';

type OrtModule = typeof import('onnxruntime-web');

export interface SessionCacheEntry {
  session: InferenceSession;
  ep: string;
  preferGpuOutputs: boolean;
  url: string;
  lastUsed?: number;
}

export type WorkerError = Error & { replyCode: string };

const WORKER_REPLY_TIMEOUT = WORKER_REPLY_ERROR_CODES.TIMEOUT;

let ort: OrtModule | null = null;
const sessions = new Map<string, SessionCacheEntry>();
const MAX_CACHED_SESSIONS = 16;
const SESSION_IDLE_TTL_MS = 5 * 60 * 1000;
function cacheSession(cacheKey: string, entry: SessionCacheEntry): void {
  entry.lastUsed = Date.now();
  if (sessions.has(cacheKey)) sessions.delete(cacheKey);
  sessions.set(cacheKey, entry);
  while (sessions.size > MAX_CACHED_SESSIONS) {
    const oldest = sessions.keys().next();
    if (oldest.done) break;
    sessions.delete(oldest.value);
  }
}

export function purgeModelSessions(modelUrl: string): void {
  const prefix = `${modelUrl}|`;
  for (const key of [...sessions.keys()]) {
    if (key === modelUrl || key.startsWith(prefix)) sessions.delete(key);
  }
}

export function purgeSessionsResolvedTo(url: string): void {
  for (const [key, entry] of sessions) {
    if (entry.url === url) sessions.delete(key);
  }
}

let fp16Disabled = false;
let sessionCreateTimeoutMs = 30000;

export function workerError(code: string, message: string): WorkerError {
  const error = new Error(message) as WorkerError;
  error.replyCode = code;
  return error;
}

export function setSessionCreateTimeout(ms: number): void {
  sessionCreateTimeoutMs = ms;
}

let ortLoader: ((url: string) => Promise<unknown>) | null = null;

export function setOrtLoader(loader: ((url: string) => Promise<unknown>) | null): void {
  ortLoader = loader;
}

function importOrt(url: string): Promise<OrtModule> {
  if (ortLoader) return ortLoader(url) as Promise<OrtModule>;
  return import(/* webpackIgnore: true */ url) as Promise<OrtModule>;
}

export async function loadOrt(url: string, wasmDir: string): Promise<void> {
  ort = await importOrt(url);
  ort.env.wasm.wasmPaths = wasmDir;
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.proxy = false;
}

export function getOrt(): OrtModule | null {
  return ort;
}

export function createFloatTensor(data: Float32Array, dims: number[]): Tensor {
  return new ort!.Tensor('float32', data, dims);
}

export function setFp16Disabled(disabled: boolean): void {
  fp16Disabled = disabled;
}

export function isShaderCompileError(error: unknown): boolean {
  return /Invalid ShaderModule|failed to create.*compute pipeline/i.test(String(error));
}

export async function getSession(
  modelUrl: string,
  modelUrlFp16: string | null,
  inputBatch: number,
  inputHeight: number,
  inputWidth: number,
  outputHeight: number,
  outputWidth: number,
  wantGpuBuffer = true,
): Promise<SessionCacheEntry> {
  const cacheKey = [
    modelUrl,
    modelUrlFp16 ?? '',
    inputBatch, inputHeight, inputWidth,
    outputHeight, outputWidth,
    wantGpuBuffer ? 'gpu-buffer' : 'gpu',
  ].join('|');
  const cached = sessions.get(cacheKey);
  if (cached) {
    if (Date.now() - (cached.lastUsed ?? 0) > SESSION_IDLE_TTL_MS) {
      sessions.delete(cacheKey);
    } else {
      cached.lastUsed = Date.now();
      sessions.delete(cacheKey);
      sessions.set(cacheKey, cached);
      return cached;
    }
  }
  if (!ort) throw new Error('worker not initialised');

  const attempts: Array<{ url: string; useGpuBuffer: boolean }> = [];
  if (wantGpuBuffer) {
    if (!fp16Disabled && modelUrlFp16 && modelUrlFp16 !== modelUrl) {
      attempts.push({ url: modelUrlFp16, useGpuBuffer: true });
      attempts.push({ url: modelUrlFp16, useGpuBuffer: false });
    }
    attempts.push({ url: modelUrl, useGpuBuffer: true });
    attempts.push({ url: modelUrl, useGpuBuffer: false });
  } else {
    if (!fp16Disabled && modelUrlFp16 && modelUrlFp16 !== modelUrl) {
      attempts.push({ url: modelUrlFp16, useGpuBuffer: false });
    }
    attempts.push({ url: modelUrl, useGpuBuffer: false });
  }

  let lastError: unknown = null;
  for (const attempt of attempts) {
    if (fp16Disabled && modelUrlFp16 && attempt.url === modelUrlFp16) continue;
    try {
      const pendingCreate = ort.InferenceSession.create(attempt.url, {
        executionProviders: ['webgpu'],
        ...(attempt.useGpuBuffer ? { preferredOutputLocation: 'gpu-buffer', enableMemPattern: false } : { enableMemPattern: false }),
        freeDimensionOverrides: buildFreeDimensionOverrides({
          batchSize: inputBatch,
          height: inputHeight,
          width: inputWidth,
          outHeight: outputHeight,
          outWidth: outputWidth,
        }),
      });
      let timedOut = false;
      void pendingCreate.then(
        late => {
          if (!timedOut || sessions.has(cacheKey)) return;
          if (fp16Disabled && attempt.url === modelUrlFp16) return;
          cacheSession(cacheKey, {
            session: late,
            ep: 'webgpu',
            preferGpuOutputs: attempt.useGpuBuffer,
            url: attempt.url,
          });
        },
        () => {},
      );
      let timer: ReturnType<typeof setTimeout> | undefined;
      let session: InferenceSession;
      try {
        session = await Promise.race<InferenceSession>([
          pendingCreate,
          new Promise((_, reject) => {
            timer = setTimeout(() => {
              timedOut = true;
              reject(workerError(WORKER_REPLY_TIMEOUT, `RealESRGAN session creation timed out after ${sessionCreateTimeoutMs}ms (${attempt.url})`));
            }, sessionCreateTimeoutMs);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
      const entry = {
        session,
        ep: 'webgpu',
        preferGpuOutputs: attempt.useGpuBuffer,
        url: attempt.url,
      };
      cacheSession(cacheKey, entry);
      return entry;
    } catch (error) {
      if (!fp16Disabled && modelUrlFp16 && modelUrlFp16 !== modelUrl
        && attempt.url === modelUrlFp16 && isShaderCompileError(error)) {
        fp16Disabled = true;
        purgeSessionsResolvedTo(modelUrlFp16);
      }
      lastError = error;
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error(typeof lastError === 'string' && lastError ? lastError : 'RealESRGAN session creation failed.');
}

export function resetSessionsForTests(): void {
  ort = null;
  sessions.clear();
  fp16Disabled = false;
  sessionCreateTimeoutMs = 30000;
}
