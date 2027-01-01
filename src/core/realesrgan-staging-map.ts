import { REALESRGAN_ERROR_CODES, withRealEsrganCode } from '../shared/realesrgan-error-codes';
import type { PipelineGpuDevice } from './pipeline-types';
import { MAP_ASYNC_TIMEOUT_MS } from './realesrgan-pipeline-helpers';

const READBACK_PROGRESS_CHECK_MS = 1;

export async function mapStagingBuffer(buffer: GPUBuffer, queue: PipelineGpuDevice['queue']): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const progressCheck = setTimeout(() => {
    void queue.onSubmittedWorkDone().catch(() => undefined);
  }, READBACK_PROGRESS_CHECK_MS);
  try {
    await Promise.race([
      buffer.mapAsync(GPUMapMode.READ),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(withRealEsrganCode(
            new Error(`RealESRGAN readback map timed out after ${MAP_ASYNC_TIMEOUT_MS}ms`),
            REALESRGAN_ERROR_CODES.PIPELINE_INFER_RETRY,
          ));
          buffer.unmap();
        }, MAP_ASYNC_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(progressCheck);
    clearTimeout(timer);
  }
}
