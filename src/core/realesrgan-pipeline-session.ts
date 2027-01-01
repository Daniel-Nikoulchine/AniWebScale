import { errorMessage } from '../shared/error-message';
import { formatRealEsrganError, REALESRGAN_ERROR_CODES } from '../shared/realesrgan-error-codes';
import { RealEsrganFrameScheduler } from '../shared/realesrgan-pacing';
import { log } from '../utils/logger';
import { RealEsrganFrameJobRunner } from './realesrgan-frame-job';
import { RealEsrganPhaseRecorder } from './realesrgan-phase-recorder';
import {
  errorStack,
  FATAL_INFERENCE_FAILURES,
  type RealEsrganRunnerBinding,
} from './realesrgan-pipeline-helpers';
import type { RealEsrganInferenceRunner } from './realesrgan-runner';
import { RealEsrganRunnerGuard } from './realesrgan-runner-guard';
import type { RealEsrganStagingClaim } from './realesrgan-staging-slots';

interface RealEsrganPipelineSessionEvents {
  onDeviceContextLost?: (() => void) | undefined;
  onFatalInferenceFailure?: (() => void) | undefined;
}

export class RealEsrganPipelineSession {
  public readonly frameJobs = new RealEsrganFrameJobRunner<RealEsrganStagingClaim, void>(
    new RealEsrganFrameScheduler(),
  );
  public readonly phases = new RealEsrganPhaseRecorder();
  public firstResultLanded = false;
  public destroyed = false;
  private activeRunner: RealEsrganInferenceRunner | null;
  private inferenceErrors = 0;
  private contextLostReported = false;
  private fatalReported = false;
  private readonly runnerGuard: RealEsrganRunnerGuard;

  constructor(
    binding: RealEsrganRunnerBinding | null,
    private readonly events: RealEsrganPipelineSessionEvents = {},
  ) {
    this.activeRunner = binding?.runner ?? null;
    this.runnerGuard = new RealEsrganRunnerGuard({
      onTimeout: (attempt, max, error) => {
        log.warn(formatRealEsrganError(REALESRGAN_ERROR_CODES.WORKER_TIMEOUT,
          `runner inference timed out (${attempt}/${max}); retrying runner next frame`),
          error,
        );
      },
      onRunnerDead: async error => {
        const dead = this.activeRunner;
        this.activeRunner = null;
        if (this.destroyed) return;
        log.warn(formatRealEsrganError(REALESRGAN_ERROR_CODES.WORKER_FAILED,
          'runner inference failed; disabling runner for this pipeline'), error);
        if (dead) await binding?.onRunnerDead?.(dead);
      },
    });
  }

  public get runner(): RealEsrganInferenceRunner | null {
    return this.activeRunner;
  }

  public rejectRunner(): void {
    this.activeRunner = null;
  }

  public guard<T>(task: () => Promise<T>): Promise<T> {
    return this.runnerGuard.guard(task);
  }

  public handleInferenceError(error: unknown, stage: string): void {
    if (this.destroyed) return;
    this.inferenceErrors += 1;
    if (!this.contextLostReported && /context lost/i.test(errorMessage(error))) {
      this.contextLostReported = true;
      log.warn('[RealESRGAN] WebGPU context lost; requesting device recovery', error);
      this.events.onDeviceContextLost?.();
    } else {
      log.warn(formatRealEsrganError(REALESRGAN_ERROR_CODES.PIPELINE_INFER_RETRY,
        'inference failed; retrying on next frame'
        + ` at drain stage=${stage}` + errorStack(error)), error);
    }
    if (!this.fatalReported && !this.firstResultLanded
        && this.inferenceErrors >= FATAL_INFERENCE_FAILURES) {
      this.fatalReported = true;
      log.error(
        '[RealESRGAN] %d inference failures without a single result; giving up on this pipeline',
        this.inferenceErrors,
      );
      this.events.onFatalInferenceFailure?.();
    }
  }
}
