import { log } from '../utils/logger';
import type { RealEsrganFrameScheduler } from '../shared/realesrgan-pacing';

interface RealEsrganFrameJob<TCapture, TResult> {
  frame: number;
  capture: () => Promise<TCapture>;
  infer: (capture: TCapture) => Promise<TResult>;
}

export class RealEsrganFrameJobRunner<TCapture, TResult> {
  private presentedFrame = -1;
  private latestInference = -1;
  private presentedDroppedCount = 0;
  private staleSkippedCount = 0;

  constructor(private readonly scheduler: RealEsrganFrameScheduler) {}

  public canProcess(frame: number, depth = 1): boolean {
    return this.scheduler.shouldProcess(frame, Math.max(1, Math.floor(depth)));
  }

  public submit(job: RealEsrganFrameJob<TCapture, TResult>, depth = 1): boolean {
    if (!this.tryAdmit(job.frame, depth)) return false;
    void this.execute(job);
    return true;
  }

  public submitStagingFrame(
    frame: number,
    claim: TCapture,
    releaseClaim: (claim: TCapture) => void,
    depth: number,
    drain: (claim: TCapture, frame: number) => Promise<void>,
  ): boolean {
    if (!this.tryAdmit(frame, depth)) {
      releaseClaim(claim);
      return false;
    }
    void (async () => {
      try {
        await drain(claim, frame);
      } finally {
        this.scheduler.markCompleted(frame);
        releaseClaim(claim);
      }
    })().catch(error => { log.debug('[RealESRGAN] Frame job drain failed', error); });
    return true;
  }

  private tryAdmit(frame: number, depth: number): boolean {
    const slots = Math.max(1, Math.floor(depth));
    if (!this.scheduler.shouldProcess(frame, slots)) {
      this.scheduler.noteSkipped(frame);
      return false;
    }
    this.scheduler.markStarted(frame);
    return true;
  }

  public beginInference(frame: number): boolean {
    if (frame <= Math.max(this.latestInference, this.presentedFrame)) {
      this.noteStaleSkipped();
      return false;
    }
    this.latestInference = frame;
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

  public notePresentedDropped(): void {
    this.presentedDroppedCount += 1;
  }

  public noteStaleSkipped(): void {
    this.staleSkippedCount += 1;
  }

  public get presentedDropped(): number {
    return this.presentedDroppedCount;
  }

  public get staleSkippedFrames(): number {
    return this.staleSkippedCount;
  }

  public shouldStaleSkip(frame: number, threshold: number): boolean {
    return this.scheduler.newestInFlightFrame() - frame > threshold;
  }

  public get skippedFrames(): number {
    return this.scheduler.skippedFrames;
  }

  public reset(): void {
    this.presentedFrame = -1;
    this.latestInference = -1;
    this.presentedDroppedCount = 0;
    this.staleSkippedCount = 0;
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
