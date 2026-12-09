import type { FrameGenerationHistory } from './frame-generation';
import {
  PRESENT_CURRENT_FRAME,
  PRESENT_INTERMEDIATE_FRAME,
  PRESENT_PREVIOUS_FRAME,
} from './renderer-presentation';
import { log } from '../utils/logger';

interface RendererFrameGeneratorDeps {
  destroyed: () => boolean;
  rebuilding: () => boolean;
  frameProcessing: () => boolean;
  video: () => HTMLVideoElement;
  frameBudgetMs: () => number;
  enabled: () => boolean;
  history: () => FrameGenerationHistory | null;
  setHistory: (history: FrameGenerationHistory | null) => void;
  historyReady: () => boolean;
  setHistoryReady: (ready: boolean) => void;
  animationId: () => number | null;
  setAnimationId: (animationId: number | null) => void;
  startedAt: () => number;
  setStartedAt: (startedAt: number) => void;
  playbackFlushPending: () => boolean;
  setPlaybackFlushPending: (pending: boolean) => void;
  ensureHistory: (enabled: boolean) => FrameGenerationHistory | null;
  releaseHistory: () => void;
  writeFactor: (factor: Float32Array<ArrayBuffer>) => void;
  presentFrame: (factor: Float32Array<ArrayBuffer>, label: string) => void;
  renderHistoryFrame: (factor: Float32Array<ArrayBuffer>, label: string) => void;
  renderGeneratedIntermediate: () => void;
  stopAnimation: () => void;
  onPlaybackStopped: () => void;
  flush: () => void;
  destroyResources: () => void;
}

export class RendererFrameGenerator {
  constructor(private readonly deps: RendererFrameGeneratorDeps) {}

  public createResources(): void {
    this.deps.destroyResources();
    this.deps.setHistory(this.deps.ensureHistory(this.deps.enabled()));
  }

  public destroyResources(): void {
    this.deps.stopAnimation();
    this.deps.setHistory(null);
    this.deps.setHistoryReady(false);
    this.deps.releaseHistory();
  }

  public prepare(encoder: GPUCommandEncoder): boolean {
    const history = this.deps.history();
    if (!this.deps.enabled() || !history) {
      this.deps.writeFactor(PRESENT_CURRENT_FRAME);
      return false;
    }
    this.deps.stopAnimation();
    if (!this.deps.historyReady()) {
      history.seed(encoder);
      this.deps.setHistoryReady(true);
      this.deps.writeFactor(PRESENT_CURRENT_FRAME);
      return false;
    }

    history.swap();
    history.capture(encoder);
    this.deps.writeFactor(PRESENT_PREVIOUS_FRAME);
    return true;
  }

  public renderHistoryFrame(factor: Float32Array<ArrayBuffer>, label: string): void {
    if (this.deps.destroyed() || !this.deps.enabled()
        || !this.deps.historyReady() || this.deps.rebuilding()) return;
    try {
      this.deps.presentFrame(factor, label);
    } catch (error) {
      log.warn('[Anime4K] Frame generation present failed:', error);
    }
  }

  public renderGeneratedIntermediate(): void {
    this.deps.renderHistoryFrame(PRESENT_INTERMEDIATE_FRAME, 'Generated intermediate frame');
  }

  public onPlaybackStopped(): void {
    this.deps.stopAnimation();
    this.deps.setPlaybackFlushPending(true);
    this.deps.flush();
  }

  public markPausedForSeek(): void {
    this.deps.stopAnimation();
    this.deps.setPlaybackFlushPending(true);
  }

  public flush(): void {
    if (!this.deps.playbackFlushPending()) return;
    if (!this.deps.video().paused && !this.deps.video().ended) {
      this.deps.setPlaybackFlushPending(false);
      return;
    }
    if (this.deps.destroyed() || !this.deps.enabled() || !this.deps.historyReady()) {
      this.deps.setPlaybackFlushPending(false);
      return;
    }
    if (this.deps.frameProcessing() || this.deps.rebuilding()) return;
    this.deps.setPlaybackFlushPending(false);
    this.deps.renderHistoryFrame(PRESENT_CURRENT_FRAME, 'Frame generation pause flush');
  }

  public scheduleIntermediate(): void {
    if (!this.deps.enabled() || this.deps.destroyed()
        || this.deps.video().paused || this.deps.video().ended) return;
    this.deps.setStartedAt(performance.now());
    const tick = (now: number) => {
      this.deps.setAnimationId(null);
      if (this.deps.destroyed() || !this.deps.enabled() || this.deps.rebuilding()) return;
      if (this.deps.frameProcessing()) {
        this.deps.setAnimationId(requestAnimationFrame(tick));
        return;
      }
      if (this.deps.video().paused || this.deps.video().ended) {
        this.deps.onPlaybackStopped();
        return;
      }
      if (now - this.deps.startedAt() >= this.deps.frameBudgetMs() * 0.5) {
        this.deps.renderGeneratedIntermediate();
        return;
      }
      this.deps.setAnimationId(requestAnimationFrame(tick));
    };
    this.deps.setAnimationId(requestAnimationFrame(tick));
  }

  public stopAnimation(): void {
    const animationId = this.deps.animationId();
    if (animationId !== null) {
      cancelAnimationFrame(animationId);
      this.deps.setAnimationId(null);
    }
  }

  public destroy(): void {
    this.deps.stopAnimation();
    this.deps.setPlaybackFlushPending(false);
  }
}
