import { REALESRGAN_ERROR_CODES } from './realesrgan-error-codes';

export interface WorkerInitMessage {
  type: 'init';
  ortUrl: string;
  wasmDir: string;
  pixelsUrl?: string;
  verbose?: boolean;
}

export interface WorkerInferMessage {
  type: 'infer';
  id: number;
  modelUrl: string;
  modelUrlFp16: string | null;
  width: number;
  height: number;
  data: Float32Array | Uint8Array;
  targetWidth?: number;
  targetHeight?: number;
  rgbaInput?: boolean;
  returnTiles?: boolean;
}

interface WorkerTileRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface WorkerInitReply {
  type: 'init';
  ok: boolean;
  error?: string;
}

export interface WorkerInferReply {
  type: 'infer';
  id: number;
  ok: boolean;
  code?: 'worker-timeout' | 'worker-failed';
  width?: number;
  height?: number;
  data?: Uint8Array<ArrayBuffer> | Float32Array;
  tiles?: WorkerTileRect[];
  tileArrays?: Float32Array[];
  featherWindow?: number;
  path?: string;
  fp16?: boolean;
  error?: string;
}

type WorkerReply = WorkerInitReply | WorkerInferReply;

export function isWorkerReply(value: unknown): value is WorkerReply {
  return typeof value === 'object' && value !== null
    && ((value as { type?: unknown }).type === 'init' || (value as { type?: unknown }).type === 'infer');
}

export const WORKER_REPLY_ERROR_CODES = {
  TIMEOUT: REALESRGAN_ERROR_CODES.WORKER_TIMEOUT,
  FAILED: REALESRGAN_ERROR_CODES.WORKER_FAILED,
} as const;

export function buildWorkerInitMessage(init: {
  ortUrl: string;
  wasmDir: string;
  pixelsUrl?: string;
  verbose?: boolean;
}): WorkerInitMessage {
  const { ortUrl, wasmDir, pixelsUrl, verbose } = init;
  const message: WorkerInitMessage = { type: 'init', ortUrl, wasmDir };
  if (typeof pixelsUrl === 'string' && pixelsUrl) message.pixelsUrl = pixelsUrl;
  if (verbose === true) message.verbose = true;
  return message;
}

export function buildWorkerInferMessage(infer: {
  id: number;
  modelUrl: string;
  modelUrlFp16: string | null;
  width: number;
  height: number;
  data: Float32Array | Uint8Array;
  targetWidth?: number;
  targetHeight?: number;
  rgbaInput?: boolean;
  returnTiles?: boolean;
}): WorkerInferMessage {
  const {
    id, modelUrl, modelUrlFp16, width, height, data, targetWidth = 0, targetHeight = 0,
    rgbaInput = false, returnTiles = false,
  } = infer;
  const message: WorkerInferMessage = { type: 'infer', id, modelUrl, modelUrlFp16, width, height, data };
  if (rgbaInput === true) message.rgbaInput = true;
  if (returnTiles === true) message.returnTiles = true;
  if (Number.isInteger(targetWidth) && Number.isInteger(targetHeight)
    && targetWidth > 0 && targetHeight > 0) {
    message.targetWidth = targetWidth;
    message.targetHeight = targetHeight;
  }
  return message;
}
