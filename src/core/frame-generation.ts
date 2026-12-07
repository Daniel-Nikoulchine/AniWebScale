import {
  PRESENT_CURRENT_FRAME,
  PRESENT_INTERMEDIATE_FRAME,
  PRESENT_PREVIOUS_FRAME,
} from './presentation-protocol';

export interface FrameGenerationHistory {
  seed(encoder: GPUCommandEncoder): void;
  capture(encoder: GPUCommandEncoder): void;
  swap(): void;
}

export interface FrameGenerationHost {
  readonly video: HTMLVideoElement;
  readonly frameBudgetMs: number;
  readonly frameGenerationEnabled: boolean;
  isDestroyed(): boolean;
  isRebuilding(): boolean;
  isFrameProcessing(): boolean;
  ensureHistory(): FrameGenerationHistory | null;
  releaseHistory(): void;
  writePresentationFactor(factor: Float32Array<ArrayBuffer>): void;
  presentFrame(factor: Float32Array<ArrayBuffer>, label: string): void;
}

export class FrameGeneration {
  private history: FrameGenerationHistory | null = null;
  private historyReady = false;
  private generatedFrameAnimationId: number | null = null;
  private frameGenerationStartedAt = 0;
  private playbackFlushPending = false;

  constructor(private readonly host: FrameGenerationHost) {}

  get historyAvailable(): boolean {
    return this.history !== null;
  }

  createResources(): void {
    this.destroyResources();
    this.history = this.host.ensureHistory();
  }

  destroyResources(): void {
    this.stopAnimation();
    this.history = null;
    this.historyReady = false;
    this.host.releaseHistory();
  }

  prepareFrame(encoder: GPUCommandEncoder): boolean {
    if (!this.host.frameGenerationEnabled || !this.history) {
      this.host.writePresentationFactor(PRESENT_CURRENT_FRAME);
      return false;
    }
    this.stopAnimation();
    if (!this.historyReady) {
      this.history.seed(encoder);
      this.historyReady = true;
      this.host.writePresentationFactor(PRESENT_CURRENT_FRAME);
      return false;
    }

    this.history.swap();
    this.history.capture(encoder);
    this.host.writePresentationFactor(PRESENT_PREVIOUS_FRAME);
    return true;
  }

  private renderHistoryFrame(factor: Float32Array<ArrayBuffer>, label: string): void {
    if (this.host.isDestroyed() || !this.host.frameGenerationEnabled
        || !this.historyReady || this.host.isRebuilding()) return;
    try {
      this.host.presentFrame(factor, label);
    } catch (error) {
      console.warn('[Anime4K] Frame generation present failed:', error);
    }
  }

  private renderGeneratedIntermediate(): void {
    this.renderHistoryFrame(PRESENT_INTERMEDIATE_FRAME, 'Generated intermediate frame');
  }

  onPlaybackStopped(): void {
    this.stopAnimation();
    this.playbackFlushPending = true;
    this.flush();
  }

  markPausedForSeek(): void {
    this.stopAnimation();
    this.playbackFlushPending = true;
  }

  flush(): void {
    if (!this.playbackFlushPending) return;
    if (!this.host.video.paused && !this.host.video.ended) {
      this.playbackFlushPending = false;
      return;
    }
    if (this.host.isDestroyed() || !this.host.frameGenerationEnabled || !this.historyReady) {
      this.playbackFlushPending = false;
      return;
    }
    if (this.host.isFrameProcessing() || this.host.isRebuilding()) return;
    this.playbackFlushPending = false;
    this.renderHistoryFrame(PRESENT_CURRENT_FRAME, 'Frame generation pause flush');
  }

  scheduleIntermediate(): void {
    if (!this.host.frameGenerationEnabled || this.host.isDestroyed()
        || this.host.video.paused || this.host.video.ended) return;
    this.frameGenerationStartedAt = performance.now();
    const tick = (now: number) => {
      this.generatedFrameAnimationId = null;
      if (this.host.isDestroyed() || !this.host.frameGenerationEnabled || this.host.isRebuilding()) return;
      if (this.host.isFrameProcessing()) {
        this.generatedFrameAnimationId = requestAnimationFrame(tick);
        return;
      }
      if (this.host.video.paused || this.host.video.ended) {
        this.onPlaybackStopped();
        return;
      }
      if (now - this.frameGenerationStartedAt >= this.host.frameBudgetMs * 0.5) {
        this.renderGeneratedIntermediate();
        return;
      }
      this.generatedFrameAnimationId = requestAnimationFrame(tick);
    };
    this.generatedFrameAnimationId = requestAnimationFrame(tick);
  }

  stopAnimation(): void {
    if (this.generatedFrameAnimationId !== null) {
      cancelAnimationFrame(this.generatedFrameAnimationId);
      this.generatedFrameAnimationId = null;
    }
  }

  destroy(): void {
    this.stopAnimation();
    this.playbackFlushPending = false;
  }
}
