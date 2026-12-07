
export interface WorkerInitMessage {
  type: 'init';
  ortUrl: string;
  wasmDir: string;
  pixelsUrl?: string;
}

export interface WorkerInferMessage {
  type: 'infer';
  id: number;
  modelUrl: string;
  modelUrlFp16: string | null;
  width: number;
  height: number;
  data: Float32Array;
  targetWidth?: number;
  targetHeight?: number;
}

export interface WorkerInitReply {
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
  data?: Uint8Array<ArrayBuffer>;
  path?: string;
  fp16?: boolean;
  error?: string;
}

export type WorkerReply = WorkerInitReply | WorkerInferReply;

export declare function isWorkerReply(value: unknown): value is WorkerReply;

export declare const WORKER_REPLY_ERROR_CODES: {
  readonly TIMEOUT: 'worker-timeout';
  readonly FAILED: 'worker-failed';
};

export declare function buildWorkerInitMessage(init: {
  ortUrl: string;
  wasmDir: string;
  pixelsUrl?: string;
}): WorkerInitMessage;

export declare function buildWorkerInferMessage(infer: {
  id: number;
  modelUrl: string;
  modelUrlFp16: string | null;
  width: number;
  height: number;
  data: Float32Array;
  targetWidth?: number;
  targetHeight?: number;
}): WorkerInferMessage;
