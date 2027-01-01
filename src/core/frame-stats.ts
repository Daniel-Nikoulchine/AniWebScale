import type { RealEsrganPhaseStats, RenderStats } from '../types';
import type { Anime4KPipeline } from './pipeline-types';
import { pipelinePhaseStats, pipelineSkippedFrames } from './pipeline-types';
import { OverloadTracker } from './render-stats';

interface FrameStatsDeps {
  pipelines: () => Anime4KPipeline[];
  finalTexture: () => GPUTexture;
  onStats: () => ((stats: RenderStats) => void) | undefined;
  phaseStats: () => RealEsrganPhaseStats | null;
  skippedFrames: () => number;
}

export class FrameStatsRecorder {
  public droppedFrames = 0;
  public frameBudgetMs = 1000 / 24;

  private renderedSinceSample = 0;
  private statsWindowStarted = performance.now();
  private smoothedRenderMs = 0;
  private realesrganSkippedHighWater = 0;
  private lastStatsEmit = 0;
  private readonly overloadTracker = new OverloadTracker();

  constructor(private readonly deps: FrameStatsDeps) {}

  public recordSubmission(cpuMs: number): void {
    if (this.smoothedRenderMs === 0) this.smoothedRenderMs = cpuMs;
    this.renderedSinceSample += 1;
    this.maybeEmit();
  }

  public recordGpuCompletion(renderMs: number): void {
    this.smoothedRenderMs = this.smoothedRenderMs === 0
      ? renderMs
      : this.smoothedRenderMs * 0.8 + renderMs * 0.2;
    this.maybeEmit();
  }

  public record(renderMs: number): void {
    this.smoothedRenderMs = this.smoothedRenderMs === 0
      ? renderMs
      : this.smoothedRenderMs * 0.8 + renderMs * 0.2;
    this.renderedSinceSample += 1;
    this.maybeEmit();
  }

  private maybeEmit(): void {
    const now = performance.now();
    if (now - this.lastStatsEmit >= 500) {
      const elapsed = Math.max(1, now - this.statsWindowStarted);
      const presentationFps = this.renderedSinceSample * 1000 / elapsed;
      const realesrgan = this.deps.phaseStats();
      const skippedTotal = this.deps.skippedFrames();
      let warning: boolean;

      if (realesrgan && realesrgan.count > 0) {
        realesrgan.enhancedFps = realesrgan.count * 1000 / elapsed;
        warning = this.overloadTracker.recordSample(
          realesrgan.inferMs > this.frameBudgetMs || realesrgan.enhancedFps < presentationFps * 0.7,
          now,
        );
        this.deps.onStats()?.({
          fps: presentationFps,
          renderMs: this.smoothedRenderMs,
          droppedFrames: this.droppedFrames + skippedTotal,
          warning,
          realesrgan,
          frameBudgetMs: this.frameBudgetMs,
        });
      } else {
        warning = this.overloadTracker.recordSample(
          this.smoothedRenderMs > this.frameBudgetMs,
          now,
        );
        this.deps.onStats()?.({
          fps: presentationFps,
          renderMs: this.smoothedRenderMs,
          droppedFrames: this.droppedFrames,
          warning,
          frameBudgetMs: this.frameBudgetMs,
        });
      }
      this.lastStatsEmit = now;
      this.statsWindowStarted = now;
      this.renderedSinceSample = 0;
    }
  }

  public collectRealesrganPhaseStats(): RealEsrganPhaseStats | null {
    let firstReported: RealEsrganPhaseStats | null = null;
    for (const pipeline of this.deps.pipelines()) {
      const stats = pipelinePhaseStats(pipeline);
      if (!stats) continue;
      if (pipeline.getOutputTexture() === this.deps.finalTexture()) return stats;
      firstReported ??= stats;
    }
    return firstReported;
  }

  public collectRealesrganSkipped(): number {
    let total = 0;
    for (const pipeline of this.deps.pipelines()) {
      total += pipelineSkippedFrames(pipeline);
    }
    if (total > this.realesrganSkippedHighWater) this.realesrganSkippedHighWater = total;
    return this.realesrganSkippedHighWater;
  }
}
