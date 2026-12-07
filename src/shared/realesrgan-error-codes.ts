export const REALESRGAN_ERROR_CODES = {
  PIPELINE_INFER_RETRY: 'infer-retry',
  WORKER_TIMEOUT: 'worker-timeout',
  WORKER_FAILED: 'worker-failed',
  WORKER_SPAWN_FAILED: 'worker-spawn-failed',
  WORKER_INIT_TIMEOUT: 'worker-init-timeout',
  SESSION_CREATE_FAILED: 'session-create-failed',
  NATIVE_FRAME_FAILED: 'native-frame-failed',
  NATIVE_FRAME_TIMEOUT: 'native-frame-timeout',
  NATIVE_HANDSHAKE_TIMEOUT: 'native-handshake-timeout',
  AUTO_CAP_STEP: 'auto-cap-step',
} as const;

export type RealEsrganErrorCode =
  (typeof REALESRGAN_ERROR_CODES)[keyof typeof REALESRGAN_ERROR_CODES];

export const NATIVE_HOST_ERROR_CODES = {
  INVALID_JSON: 'invalid_json',
  UNKNOWN_TYPE: 'unknown_type',
  MESSAGE_TOO_LARGE: 'message_too_large',
  INVALID_REQUEST: 'invalid_request',
  INVALID_DATA: 'invalid_data',
  INFERENCE_FAILED: 'inference_failed',
  DMA_BUF_UNSUPPORTED: 'dma_buf_unsupported',
  SHM_PATH_REJECTED: 'shm_path_rejected',
  SHM_OPEN_FAILED: 'shm_open_failed',
  SHM_READ_FAILED: 'shm_read_failed',
  SHM_WRITE_FAILED: 'shm_write_failed',
  SHM_WRITE_INCOMPLETE: 'shm_write_incomplete',
} as const;

export const REALESRGAN_TRANSIENT_ERROR_CODES: ReadonlyArray<RealEsrganErrorCode> = [
  REALESRGAN_ERROR_CODES.PIPELINE_INFER_RETRY,
  REALESRGAN_ERROR_CODES.WORKER_TIMEOUT,
  REALESRGAN_ERROR_CODES.NATIVE_FRAME_FAILED,
  REALESRGAN_ERROR_CODES.NATIVE_FRAME_TIMEOUT,
  REALESRGAN_ERROR_CODES.NATIVE_HANDSHAKE_TIMEOUT,
];

export const REALESRGAN_FATAL_ERROR_CODES: ReadonlyArray<RealEsrganErrorCode> = [
  REALESRGAN_ERROR_CODES.WORKER_FAILED,
  REALESRGAN_ERROR_CODES.WORKER_SPAWN_FAILED,
  REALESRGAN_ERROR_CODES.WORKER_INIT_TIMEOUT,
  REALESRGAN_ERROR_CODES.SESSION_CREATE_FAILED,
];

export function formatRealEsrganError(code: RealEsrganErrorCode, detail: string): string {
  return `[RealESRGAN:${code}] ${detail}`;
}

export type RealEsrganCodedError = Error & { code: RealEsrganErrorCode };

export function withRealEsrganCode(error: Error, code: RealEsrganErrorCode): RealEsrganCodedError {
  (error as { code?: RealEsrganErrorCode }).code = code;
  return error as RealEsrganCodedError;
}

export function realEsrganErrorCodeOf(error: unknown): RealEsrganErrorCode | null {
  if (!error || typeof error !== 'object' || !('code' in error)) return null;
  const code = (error as { code: unknown }).code;
  return typeof code === 'string'
    && (Object.values(REALESRGAN_ERROR_CODES) as string[]).includes(code)
    ? (code as RealEsrganErrorCode)
    : null;
}
