import { RealEsrganBufferPool } from '../shared/realesrgan-buffer-pool';
import type { RealEsrganPhaseStats } from '../types';
import { log } from '../utils/logger';
import type { Anime4KPipeline, PipelineConstructor, PipelineGpuDevice } from './pipeline-types';
import type { RealEsrganFrameStrategy } from './realesrgan-frame-strategy';
import {
  POOL_MAX_TOTAL_BYTES,
  runnerSupportsTargetDownscale,
  type PipelineDescriptor,
  type RealEsrganRunnerBinding,
} from './realesrgan-pipeline-helpers';
import { RealEsrganPipelineOutput } from './realesrgan-pipeline-output';
import { RealEsrganPipelineSession } from './realesrgan-pipeline-session';
import { createRealEsrganPipelineSetup } from './realesrgan-pipeline-setup';
import { RealEsrganReadbackStrategy } from './realesrgan-readback-strategy';
import type { RealEsrganStagingSlots } from './realesrgan-staging-slots';
import { RealEsrganTextureFrame } from './realesrgan-texture-frame';
import { RealEsrganTextureStrategy } from './realesrgan-texture-strategy';

export type { RealEsrganRunnerBinding };

const STAGING_BUFFER_COUNT = 8;
const SKIP_LOG_INTERVAL = 60;

type PipelineSetup = ReturnType<typeof createRealEsrganPipelineSetup>;

export function createRealEsrganPipelineClass(
  binding: RealEsrganRunnerBinding | null = null,
): PipelineConstructor {
  return class RealEsrganPipeline implements Anime4KPipeline {
    private readonly device: PipelineGpuDevice;
    private readonly inputTexture: GPUTexture;
    private readonly setup: PipelineSetup;
    private readonly session: RealEsrganPipelineSession;
    private readonly strategy: RealEsrganFrameStrategy;
    private readonly stagingSlots: RealEsrganStagingSlots;
    private readonly pool = new RealEsrganBufferPool(2, POOL_MAX_TOTAL_BYTES);
    private readonly primeView: GPUTextureView;
    private pendingPrime: Promise<boolean> | null = null;
    private frameCounter = 0;
    private readonly skipped = { slot: 0, busy: 0, queue: 0 };
    private skipLogAt = 0;

    constructor({ device, inputTexture, params, targetDimensions, onDeviceContextLost, onFatalInferenceFailure }: PipelineDescriptor) {
      this.device = device;
      this.inputTexture = inputTexture;
      this.session = new RealEsrganPipelineSession(binding, { onDeviceContextLost, onFatalInferenceFailure });
      const runner = binding?.runner;
      this.setup = createRealEsrganPipelineSetup({
        supportsTextureInference: !!runner?.runTexture,
        maxTextureInferencePixels: runner?.maxTexturePixels,
        device,
        inputTexture,
        params,
        targetDimensions,
        supportsTargetDownscale: runnerSupportsTargetDownscale(runner),
        stagingBufferCount: runner?.kind === 'native'
          ? Math.min(STAGING_BUFFER_COUNT, runner.maxInFlight ?? 1)
          : STAGING_BUFFER_COUNT,
      });
      this.stagingSlots = this.setup.stagingSlots;
      this.primeView = this.setup.outputTexture.createView();
      this.strategy = this.setup.textureInference
        ? this.createTextureStrategy(runner?.supportsDenseQueue)
        : this.createReadbackStrategy();
      this.attachRunner();
    }

    private createTextureStrategy(denseQueue: boolean | undefined): RealEsrganFrameStrategy {
      const { outputTexture, inferenceWidth, inferenceHeight } = this.setup;
      return new RealEsrganTextureStrategy({
        session: this.session,
        queue: this.device.queue,
        texture: new RealEsrganTextureFrame(
          this.device, this.inputTexture, denseQueue, inferenceWidth, inferenceHeight,
        ),
        outputTexture,
        inferenceWidth,
        inferenceHeight,
      });
    }

    private createReadbackStrategy(): RealEsrganFrameStrategy {
      const { setup, session, pool } = this;
      return new RealEsrganReadbackStrategy({
        session,
        queue: this.device.queue,
        inputTexture: this.inputTexture,
        downscale: setup.downscale,
        output: new RealEsrganPipelineOutput(
          this.device, setup.outputTexture, setup.outputWidth, setup.outputHeight,
          setup.inferenceWidth, setup.inferenceHeight, pool,
          () => session.frameJobs.notePresentedDropped(),
        ),
        pool,
        format: setup.readbackFormat,
        bytesPerRow: setup.readbackBytesPerRow,
        byteLength: setup.readbackByteLength,
        inferenceWidth: setup.inferenceWidth,
        inferenceHeight: setup.inferenceHeight,
        transportTargetWidth: setup.transportTargetWidth,
        transportTargetHeight: setup.transportTargetHeight,
      });
    }

    private attachRunner(): void {
      const { runner } = this.session;
      if (!runner) return;
      const { inferenceWidth, inferenceHeight } = this.setup;
      const { maxFrameDim } = runner;
      if (maxFrameDim !== undefined && (inferenceWidth > maxFrameDim || inferenceHeight > maxFrameDim)) {
        log.warn(`[RealESRGAN] inference ${inferenceWidth}x${inferenceHeight} exceeds the runner limit ${maxFrameDim}; this video runs without a runner.`);
        this.session.rejectRunner();
        return;
      }
      runner.onFramePath = path => {
        log.info('[RealESRGAN] runner composition path:', path);
      };
      log.info(`[RealESRGAN] pipeline runner=${runner.kind ?? 'unknown'} depth=${this.inferenceDepth()} `
        + `infer=${inferenceWidth}x${inferenceHeight}`);
    }

    public pass(encoder: GPUCommandEncoder): void {
      const { session, strategy, stagingSlots } = this;
      if (session.destroyed) return;
      this.frameCounter += 1;
      const frame = this.frameCounter;
      const leaked = stagingSlots.releasePending();
      if (leaked) {
        strategy.invalidate?.();
        this.skipFrame(leaked.frame, 'queue');
      }
      if (!session.frameJobs.canProcess(frame, this.inferenceDepth())) {
        this.skipFrame(frame, 'busy');
        return;
      }
      const claim = stagingSlots.claim();
      if (!claim) {
        this.skipFrame(frame, 'slot');
        return;
      }
      try {
        this.pendingPrime = session.firstResultLanded ? null : this.primeOutputTexture(encoder, frame);
        strategy.encode(encoder, claim.buffer, frame);
        stagingSlots.markPending(claim, frame);
      } catch (error) {
        strategy.invalidate?.();
        stagingSlots.release(claim);
        this.skipFrame(frame, 'queue');
        throw error;
      }
    }

    public afterSubmit(): void {
      const { session, strategy, stagingSlots } = this;
      const pending = stagingSlots.takePending();
      if (!pending) return;
      const { claim, frame } = pending;
      if (session.destroyed) {
        stagingSlots.release(claim);
        return;
      }
      const prime = this.pendingPrime;
      this.pendingPrime = null;
      const submitted = session.frameJobs.submitStagingFrame(
        frame, claim, released => { stagingSlots.release(released); }, this.inferenceDepth(),
        slot => strategy.process(slot, frame, prime),
      );
      if (!submitted) {
        strategy.invalidate?.();
        this.noteSkip('busy');
      }
    }

    private async primeOutputTexture(encoder: GPUCommandEncoder, frame: number): Promise<boolean> {
      const { outputTexture, primePipeline, inputBindGroup } = this.setup;
      try {
        if (frame <= 2) {
          log.info('[RealESRGAN] priming output', outputTexture.width, 'x', outputTexture.height,
            'from', this.inputTexture.width, 'x', this.inputTexture.height, 'fmt', outputTexture.format);
        }
        this.device.pushErrorScope('validation');
        let encoded = false;
        try {
          const renderPass = encoder.beginRenderPass({
            colorAttachments: [{
              view: this.primeView,
              loadOp: 'clear',
              clearValue: { r: 0, g: 0, b: 0, a: 1 },
              storeOp: 'store',
            }],
          });
          renderPass.setPipeline(primePipeline);
          renderPass.setBindGroup(0, inputBindGroup);
          renderPass.draw(6);
          renderPass.end();
          encoded = true;
        } finally {
          const error = await this.device.popErrorScope();
          if (error) {
            log.warn('[RealESRGAN] prime validation error:', error.message);
            encoded = false;
          }
        }
        return encoded;
      } catch (error) {
        log.warn('[RealESRGAN] output texture priming failed; first frames may be black', error);
        return false;
      }
    }

    private skipFrame(frame: number, reason: keyof typeof this.skipped): void {
      this.session.frameJobs.noteSkipped(frame);
      this.noteSkip(reason);
    }

    private noteSkip(reason: keyof typeof this.skipped): void {
      this.skipped[reason] += 1;
      const { slot, busy, queue } = this.skipped;
      const total = slot + busy + queue;
      if (total - this.skipLogAt < SKIP_LOG_INTERVAL) return;
      this.skipLogAt = total;
      log.info(`[RealESRGAN] skipping arrivals: ${total} total (no-slot ${slot}, busy ${busy}, queue ${queue})`);
    }

    private inferenceDepth(): number {
      const runnerDepth = this.session.runner?.maxInFlight ?? 1;
      const depth = Number.isInteger(runnerDepth) ? runnerDepth : 1;
      return Math.min(this.stagingSlots.count, Math.max(1, depth));
    }

    public getPhaseStats(): RealEsrganPhaseStats | null {
      return this.session.phases.take(this.session.runner?.precision ?? 'fp32');
    }

    public getOutputTexture(): GPUTexture {
      return this.setup.outputTexture;
    }

    public getOutputDimensions(): { width: number; height: number } {
      return { width: this.setup.outputWidth, height: this.setup.outputHeight };
    }

    public getSkippedFrames(): number {
      const { skippedFrames, presentedDropped, staleSkippedFrames } = this.session.frameJobs;
      return skippedFrames + presentedDropped + staleSkippedFrames;
    }

    public destroy(): void {
      if (this.session.destroyed) return;
      this.session.destroyed = true;
      this.session.frameJobs.reset();
      const releases: Array<() => void> = [
        () => this.strategy.destroy(),
        () => this.stagingSlots.destroy(),
        () => this.setup.outputTexture.destroy(),
        () => this.pool.clear(),
      ];
      for (const release of releases) {
        try {
          release();
        } catch (error) {
          log.warn('[RealESRGAN] Pipeline cleanup failed:', error);
        }
      }
    }
  };
}
