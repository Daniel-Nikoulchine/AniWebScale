import type { RealEsrganFrameScheduler } from '../shared/realesrgan-pacing';

export interface RealEsrganFrameJob<TCapture, TResult> {
  frame: number;
  capture: () => Promise<TCapture>;
  infer: (capture: TCapture) => Promise<TResult>;
}

export class RealEsrganFrameJobRunner<TCapture, TResult> {
  private presentedFrame = -1;

  constructor(private readonly scheduler: RealEsrganFrameScheduler) {}

  public submit(job: RealEsrganFrameJob<TCapture, TResult>, depth = 1): boolean {
    const slots = Math.max(1, Math.floor(depth));
    if (!this.scheduler.shouldProcess(job.frame, slots)) {
      this.scheduler.noteSkipped(job.frame);
      return false;
    }

    this.scheduler.markStarted(job.frame);
    void this.execute(job);
    return true;
  }

  public claimPresentation(frame: number): boolean {
    if (frame <= this.presentedFrame) return false;
    this.presentedFrame = frame;
    return true;
  }

  public noteSkipped(frame: number): void {
    this.scheduler.noteSkipped(frame);
  }

  public newestInFlightFrame(): number {
    return this.scheduler.newestInFlightFrame();
  }

  public shouldStaleSkip(frame: number, threshold: number): boolean {
    return this.scheduler.newestInFlightFrame() - frame > threshold;
  }

  public get skippedFrames(): number {
    return this.scheduler.skippedFrames;
  }

  public reset(): void {
    this.presentedFrame = -1;
    this.scheduler.reset();
  }

  private async execute(job: RealEsrganFrameJob<TCapture, TResult>): Promise<void> {
    try {
      const capture = await job.capture();
      await job.infer(capture);
    } finally {
      this.scheduler.markCompleted(job.frame);
    }
  }
}
