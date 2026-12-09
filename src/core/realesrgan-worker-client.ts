import { errorMessage } from '../shared/error-message';
import { log } from '../utils/logger';
export interface RealEsrganWorkerHandle {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  terminate(): void;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: { message?: string }) => void) | null;
}

import type {
  WorkerInferMessage,
  WorkerInitMessage,
} from '../shared/realesrgan-worker-protocol';
import {
  buildWorkerInferMessage,
  buildWorkerInitMessage,
  isWorkerReply,
  WORKER_REPLY_ERROR_CODES,
} from '../shared/realesrgan-worker-protocol';
import { formatRealEsrganError, REALESRGAN_ERROR_CODES, withRealEsrganCode } from '../shared/realesrgan-error-codes';
import { splitBatchedOutput } from '../shared/realesrgan-compose-kernels';
import type { WorkerInferReply } from '../shared/realesrgan-worker-protocol';
import type { RealEsrganFrameResult, RealEsrganInferenceRunner } from './realesrgan-runner';

export type { RealEsrganFrameResult, RealEsrganInferenceRunner } from './realesrgan-runner';

interface RealEsrganWorkerClientOptions {
  resolveUrl?: (path: string) => string;
  loadScript?: (url: string) => Promise<string>;
  createBlobUrl?: (source: string) => string;
  spawnWorker?: (blobUrl: string) => RealEsrganWorkerHandle;
  revokeBlobUrl?: (blobUrl: string) => void;
  initTimeoutMs?: number;
  inferTimeoutMs?: number;
  maxConcurrentRequests?: number;
  pixelsWasmPath?: string;
  verboseLogging?: boolean;
}

interface PendingInference {
  resolve: (data: RealEsrganFrameResult) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const DEFAULT_INIT_TIMEOUT_MS = 15_000;
const DEFAULT_INFER_TIMEOUT_MS = 18_000;

function buildTiledFrameResult(value: WorkerInferReply): RealEsrganFrameResult | null {
  const outWidth = value.width ?? 0;
  const outHeight = value.height ?? 0;
  const featherWindow = value.featherWindow ?? 0;
  const rects = value.tiles ?? [];
  if (!Number.isInteger(outWidth) || !Number.isInteger(outHeight) || outWidth <= 0 || outHeight <= 0
    || !Number.isInteger(featherWindow) || featherWindow <= 0 || rects.length === 0) {
    return null;
  }
  for (const rect of rects) {
    if (!Number.isInteger(rect.x) || !Number.isInteger(rect.y)
      || !Number.isInteger(rect.width) || !Number.isInteger(rect.height)
      || rect.x < 0 || rect.y < 0 || rect.width <= 0 || rect.height <= 0) {
      return null;
    }
  }
  let tiles;
  if (value.data instanceof Float32Array) {
    const upPixels = (rects[0]!.width * 4) * (rects[0]!.height * 4);
    if (value.data.length !== rects.length * 3 * upPixels) return null;
    tiles = splitBatchedOutput(value.data, rects);
  } else if (Array.isArray(value.tileArrays) && value.tileArrays.length === rects.length) {
    const arraysValid = value.tileArrays.every((rgb, index) => {
      const rect = rects[index]!;
      return rgb instanceof Float32Array && rgb.length === 3 * (rect.width * 4) * (rect.height * 4);
    });
    if (!arraysValid) return null;
    tiles = rects.map((rect, index) => ({ ...rect, rgb: value.tileArrays![index]! }));
  } else {
    return null;
  }
  return {
    data: new Uint8Array(0),
    width: outWidth,
    height: outHeight,
    precision: 'fp32',
    tiles: { tiles, featherWindow, outWidth, outHeight },
  };
}

export class RealEsrganWorkerClient implements RealEsrganInferenceRunner {
  private readonly worker: RealEsrganWorkerHandle;
  private readonly pending = new Map<number, PendingInference>();
  private readonly inferTimeoutMs: number;
  private readonly maxConcurrentRequests: number;
  private activeRequests = 0;
  private readonly requestQueue: Array<{
    message: WorkerInferMessage;
    resolve: (data: RealEsrganFrameResult) => void;
    reject: (error: Error) => void;
  }> = [];
  private nextId = 1;
  private disposed = false;
  public readonly kind = 'worker' as const;
  public onFramePath: ((path: string) => void) | null = null;
  private lastLoggedPath: string | null = null;

  private constructor(worker: RealEsrganWorkerHandle, inferTimeoutMs: number, maxConcurrentRequests: number) {
    this.worker = worker;
    this.inferTimeoutMs = inferTimeoutMs;
    this.maxConcurrentRequests = Math.max(1, Math.floor(maxConcurrentRequests));
    this.worker.onmessage = event => this.handleMessage(event.data);
    this.worker.onerror = event => this.failAll(new Error(event.message ?? 'RealESRGAN worker error'));
  }

  static async create(options: RealEsrganWorkerClientOptions = {}): Promise<RealEsrganWorkerClient | null> {
    const resolveUrl = options.resolveUrl
      ?? ((path: string) => chrome.runtime.getURL(path));
    const loadScript = options.loadScript
      ?? (async (url: string) => {
        const response = await fetch(url);
        if (!response.ok) throw new Error(`Failed to fetch worker script: ${response.status}`);
        return response.text();
      });
    const createBlobUrl = options.createBlobUrl
      ?? ((source: string) => URL.createObjectURL(new Blob([source], { type: 'text/javascript' })));
    const spawnWorker = options.spawnWorker
      ?? ((blobUrl: string) => new Worker(blobUrl, { type: 'module' }) as unknown as RealEsrganWorkerHandle);
    const revokeBlobUrl = options.revokeBlobUrl
      ?? ((blobUrl: string) => URL.revokeObjectURL(blobUrl));
    const initTimeoutMs = options.initTimeoutMs ?? DEFAULT_INIT_TIMEOUT_MS;
    const inferTimeoutMs = options.inferTimeoutMs ?? DEFAULT_INFER_TIMEOUT_MS;
    const maxConcurrentRequests = options.maxConcurrentRequests
      ?? Math.max(2, Math.min(8, typeof navigator !== 'undefined' ? navigator.hardwareConcurrency || 2 : 2));

    let worker: RealEsrganWorkerHandle;
    try {
      const scriptUrl = resolveUrl('chunks/realesrgan-inference-worker.js');
      const source = await loadScript(scriptUrl);
      const blobUrl = createBlobUrl(source);
      try {
        worker = spawnWorker(blobUrl);
      } finally {
        revokeBlobUrl(blobUrl);
      }
    } catch (error) {
      const message = errorMessage(error);
      const name = error instanceof Error ? error.name : 'Error';
      log.warn(formatRealEsrganError(REALESRGAN_ERROR_CODES.WORKER_SPAWN_FAILED,
        `worker spawn failed (${name}: ${message}); falling back to main-thread session.`,
      ));
      return null;
    }

    const client = new RealEsrganWorkerClient(worker, inferTimeoutMs, maxConcurrentRequests);
    const initialised = await client.initialise(
      resolveUrl,
      initTimeoutMs,
      options.pixelsWasmPath ? resolveUrl(options.pixelsWasmPath) : undefined,
      options.verboseLogging === true,
    );
    if (!initialised) {
      log.warn(formatRealEsrganError(REALESRGAN_ERROR_CODES.WORKER_INIT_TIMEOUT,
        `worker init handshake timed out (>${initTimeoutMs}ms); main-thread session will be used.`,
      ));
      client.dispose();
      return null;
    }
    return client;
  }

  private initialise(
    resolveUrl: (path: string) => string,
    timeoutMs: number,
    pixelsUrl?: string,
    verbose = false,
  ): Promise<boolean> {
    const message: WorkerInitMessage = buildWorkerInitMessage({
      ortUrl: resolveUrl('ort/ort.webgpu.min.mjs'),
      wasmDir: resolveUrl('ort/'),
      ...(pixelsUrl ? { pixelsUrl } : {}),
      ...(verbose ? { verbose: true } : {}),
    });
    return new Promise<boolean>(resolve => {
      const timer = setTimeout(() => {
        this.initResolver = null;
        resolve(false);
      }, timeoutMs);
      this.initResolver = ok => {
        clearTimeout(timer);
        this.initResolver = null;
        resolve(ok);
      };
      try {
        this.worker.postMessage(message);
      } catch {
        clearTimeout(timer);
        this.initResolver = null;
        resolve(false);
      }
    });
  }

  private initResolver: ((ok: boolean) => void) | null = null;

  private handleMessage(value: unknown): void {
    if (!isWorkerReply(value)) return;
    if (value.type === 'init') {
      this.initResolver?.(value.ok);
      return;
    }
    const pending = this.pending.get(value.id);
    if (!pending) return;
    this.pending.delete(value.id);
    this.activeRequests = Math.max(0, this.activeRequests - 1);
    clearTimeout(pending.timer);
    let framePath: string | null = null;
    if (value.ok && Array.isArray(value.tiles) && value.tiles.length > 0) {
      const built = buildTiledFrameResult(value);
      if (!built) {
        pending.reject(new Error('RealESRGAN worker returned an invalid tiled output shape.'));
      } else {
        if (value.path && value.path !== this.lastLoggedPath) {
          this.lastLoggedPath = value.path;
          framePath = value.path;
        }
        pending.resolve(built);
      }
    } else if (value.ok && value.data instanceof Uint8Array) {
      const outputWidth = value.width ?? 0;
      const outputHeight = value.height ?? 0;
      if (!Number.isInteger(outputWidth) || !Number.isInteger(outputHeight)
        || outputWidth <= 0 || outputHeight <= 0
        || value.data.length !== outputWidth * outputHeight * 4) {
        pending.reject(new Error('RealESRGAN worker returned an invalid output shape.'));
        this.pumpRequests();
        return;
      }
      if (value.path && value.path !== this.lastLoggedPath) {
        this.lastLoggedPath = value.path;
        framePath = value.path;
      }
      pending.resolve({
        data: value.data,
        width: outputWidth,
        height: outputHeight,
        precision: 'fp32',
      });
    } else {
      const text = value.error ?? 'RealESRGAN worker inference failed';
      pending.reject(withRealEsrganCode(new Error(text),
        value.code === WORKER_REPLY_ERROR_CODES.TIMEOUT
          ? REALESRGAN_ERROR_CODES.WORKER_TIMEOUT
          : REALESRGAN_ERROR_CODES.WORKER_FAILED));
    }
    this.pumpRequests();
    if (framePath !== null) {
      try {
        this.onFramePath?.(framePath);
      } catch (error) {
        log.warn('[RealESRGAN] onFramePath hook threw; frame already settled', error);
      }
    }
  }

  private failAll(error: Error): void {
    this.initResolver?.(false);
    this.initResolver = null;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    while (this.requestQueue.length) this.requestQueue.shift()!.reject(error);
    this.activeRequests = 0;
  }

  private pumpRequests(): void {
    if (this.disposed || this.activeRequests >= this.maxConcurrentRequests) return;
    const request = this.requestQueue.shift();
    if (!request) return;
    this.activeRequests += 1;
    const { message, resolve, reject } = request;
    const timer = setTimeout(() => {
      this.pending.delete(message.id);
      this.activeRequests = Math.max(0, this.activeRequests - 1);
      reject(withRealEsrganCode(new Error('RealESRGAN worker inference timed out.'),
        REALESRGAN_ERROR_CODES.WORKER_TIMEOUT));
      this.pumpRequests();
    }, this.inferTimeoutMs);
    this.pending.set(message.id, { resolve, reject, timer });
    try {
      this.worker.postMessage(message, [message.data.buffer]);
    } catch (error) {
      this.pending.delete(message.id);
      this.activeRequests = Math.max(0, this.activeRequests - 1);
      clearTimeout(timer);
      reject(error instanceof Error ? error : new Error(String(error)));
      this.pumpRequests();
    }
    this.pumpRequests();
  }

  runFrame(
    modelUrl: string,
    modelUrlFp16: string | null,
    width: number,
    height: number,
    data: Float32Array,
    targetWidth = 0,
    targetHeight = 0,
  ): Promise<RealEsrganFrameResult> {
    if (this.disposed) return Promise.reject(new Error('RealESRGAN worker client is disposed.'));
    const message: WorkerInferMessage = buildWorkerInferMessage({
      id: this.nextId++,
      modelUrl, modelUrlFp16, width, height, data: new Float32Array(data), targetWidth, targetHeight,
    });
    return this.enqueueInfer(message);
  }

  runFrameRgbaInput(
    modelUrl: string,
    modelUrlFp16: string | null,
    width: number,
    height: number,
    data: Uint8Array,
    targetWidth = 0,
    targetHeight = 0,
  ): Promise<RealEsrganFrameResult> {
    if (this.disposed) return Promise.reject(new Error('RealESRGAN worker client is disposed.'));
    const message: WorkerInferMessage = buildWorkerInferMessage({
      id: this.nextId++,
      modelUrl, modelUrlFp16, width, height,
      data: new Uint8Array(data),
      targetWidth, targetHeight,
      rgbaInput: true,
      returnTiles: true,
    });
    return this.enqueueInfer(message);
  }

  private enqueueInfer(message: WorkerInferMessage): Promise<RealEsrganFrameResult> {
    return new Promise<RealEsrganFrameResult>((resolve, reject) => {
      this.requestQueue.push({ message, resolve, reject });
      this.pumpRequests();
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.failAll(new Error('RealESRGAN worker client is disposed.'));
    this.worker.onmessage = null;
    this.worker.onerror = null;
    this.worker.terminate();
  }
}
