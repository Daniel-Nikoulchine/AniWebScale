import { REALESRGAN_ERROR_CODES } from './realesrgan-error-codes';

export function isWorkerReply(value) {
  return typeof value === 'object' && value !== null
    && (value.type === 'init' || value.type === 'infer');
}

export const WORKER_REPLY_ERROR_CODES = {
  TIMEOUT: REALESRGAN_ERROR_CODES.WORKER_TIMEOUT,
  FAILED: REALESRGAN_ERROR_CODES.WORKER_FAILED,
};

export function buildWorkerInitMessage({ ortUrl, wasmDir, pixelsUrl }) {
  const message = { type: 'init', ortUrl, wasmDir };
  if (typeof pixelsUrl === 'string' && pixelsUrl) message.pixelsUrl = pixelsUrl;
  return message;
}

export function buildWorkerInferMessage({
  id, modelUrl, modelUrlFp16, width, height, data, targetWidth = 0, targetHeight = 0,
  rgbaInput = false, returnTiles = false,
}) {
  const message = { type: 'infer', id, modelUrl, modelUrlFp16, width, height, data };
  if (rgbaInput === true) message.rgbaInput = true;
  if (returnTiles === true) message.returnTiles = true;
  if (Number.isInteger(targetWidth) && Number.isInteger(targetHeight)
    && targetWidth > 0 && targetHeight > 0) {
    message.targetWidth = targetWidth;
    message.targetHeight = targetHeight;
  }
  return message;
}
