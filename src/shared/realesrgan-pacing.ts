export class RealEsrganFrameScheduler {
  private readonly inFlight = new Set<number>();
  private newestSeenFrame = -1;
  private skipped = 0;

  shouldProcess(frameIndex: number, depth = 1): boolean {
    return this.inFlight.size < Math.max(1, Math.floor(depth))
      && frameIndex > this.newestSeenFrame;
  }

  markStarted(frameIndex: number): void {
    this.inFlight.add(frameIndex);
    if (frameIndex > this.newestSeenFrame) this.newestSeenFrame = frameIndex;
  }

  noteSkipped(frameIndex: number): void {
    if (frameIndex <= this.newestSeenFrame) return;
    if (this.inFlight.size > 0) {
      this.skipped += frameIndex - this.newestSeenFrame;
    }
    this.newestSeenFrame = frameIndex;
  }

  markCompleted(frameIndex: number): void {
    this.inFlight.delete(frameIndex);
  }

  newestInFlightFrame(): number {
    let newest = -1;
    for (const frame of this.inFlight) {
      if (frame > newest) newest = frame;
    }
    return newest;
  }

  get skippedFrames(): number {
    return this.skipped;
  }

  reset(): void {
    this.inFlight.clear();
    this.newestSeenFrame = -1;
    this.skipped = 0;
  }
}
