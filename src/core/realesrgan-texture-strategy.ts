import { fullContentRect } from '../shared/realesrgan-letterbox';
import { copyMappedRange } from '../shared/realesrgan-readback';
import type { PipelineGpuDevice } from './pipeline-types';
import type { RealEsrganFrameStrategy } from './realesrgan-frame-strategy';
import type { RealEsrganPipelineSession } from './realesrgan-pipeline-session';
import { mapStagingBuffer } from './realesrgan-staging-map';
import type { RealEsrganStagingClaim } from './realesrgan-staging-slots';
import { RealEsrganTextureFrame } from './realesrgan-texture-frame';

interface RealEsrganTextureStrategyOptions {
  session: RealEsrganPipelineSession;
  queue: PipelineGpuDevice['queue'];
  texture: RealEsrganTextureFrame;
  outputTexture: GPUTexture;
  inferenceWidth: number;
  inferenceHeight: number;
}

export class RealEsrganTextureStrategy implements RealEsrganFrameStrategy {
  private packedFrame = 0;
  private completion = Promise.resolve();

  constructor(private readonly options: RealEsrganTextureStrategyOptions) {}

  public encode(encoder: GPUCommandEncoder, staging: GPUBuffer, frame: number): void {
    if (this.options.texture.encode(encoder, staging)) this.packedFrame = frame;
  }

  public process(claim: RealEsrganStagingClaim, frame: number): Promise<void> {
    return new Promise<void>((release, reject) => {
      this.completion = this.infer(
        claim, frame, this.completion, this.options.session.firstResultLanded ? release : undefined,
      );
      void this.completion.then(release, reject);
    });
  }

  public invalidate(): void {
    this.options.texture.markPresented(null);
  }

  public destroy(): void {
    this.options.texture.destroy();
  }

  private async infer(
    claim: RealEsrganStagingClaim,
    frame: number,
    previous: Promise<void>,
    onSubmitted?: () => void,
  ): Promise<void> {
    const { session, texture, outputTexture } = this.options;
    const runner = session.runner;
    if (!runner?.runTexture) return;
    const start = performance.now();
    let stage = 'scan';
    try {
      const packed = this.packedFrame === frame;
      let plan: ReturnType<RealEsrganTextureFrame['plan']>;
      if (packed) {
        const crop = fullContentRect(this.options.inferenceWidth, this.options.inferenceHeight);
        plan = { crop, changed: crop };
      } else {
        const words = await this.readBounds(claim);
        if (!words) return;
        await previous;
        if (session.destroyed || session.runner !== runner) return;
        plan = texture.plan(words);
      }
      if (!plan) return;
      const { crop, changed } = plan;
      stage = 'infer';
      const inferStart = performance.now();
      const release = packed && onSubmitted ? () => { void previous.then(onSubmitted); } : onSubmitted;
      await session.guard(() => runner.runTexture!(texture.pixels, outputTexture, crop, changed, release));
      if (session.destroyed) return;
      texture.markPresented(crop);
      session.frameJobs.claimPresentation(frame);
      session.firstResultLanded = true;
      session.phases.record({
        readbackMs: inferStart - start,
        inferMs: performance.now() - inferStart,
        composeMs: 0,
        usedRunner: true,
        servedNative: false,
        composedOnGpu: true,
      });
    } catch (error) {
      await previous;
      this.invalidate();
      session.handleInferenceError(error, stage);
    }
  }

  private async readBounds(claim: RealEsrganStagingClaim): Promise<Uint32Array | null> {
    await mapStagingBuffer(claim.buffer, this.options.queue);
    try {
      if (this.options.session.destroyed) return null;
      const bytes = new Uint8Array(RealEsrganTextureFrame.readbackBytes);
      copyMappedRange(claim.buffer.getMappedRange(), bytes);
      return new Uint32Array(bytes.buffer);
    } finally {
      claim.buffer.unmap();
    }
  }
}
