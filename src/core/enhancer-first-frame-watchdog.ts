import { ANIME4K_APPLIED_ATTR } from '../constants';
import { log } from '../utils/logger';

interface EnhancerFirstFrameWatchdogDeps {
  isDestroyed: () => boolean;
  hasRenderer: () => boolean;
  video: () => HTMLVideoElement;
  isCanvasVisible: () => boolean;
  stopEnhancement: () => Promise<void>;
  startEnhancement: () => Promise<void>;
}

export class EnhancerFirstFrameWatchdog {
  private timer: number | undefined = undefined;
  private waitingForPlayback = false;
  private armed = false;
  private fired = false;
  private readonly onPlayback = (): void => {
    if (!this.waitingForPlayback) return;
    const video = this.deps.video();
    if (video.paused || video.ended || (typeof document !== 'undefined' && document.hidden)) return;
    this.waitingForPlayback = false;
    this.schedule();
  };

  constructor(private readonly deps: EnhancerFirstFrameWatchdogDeps) {}

  public arm(): void {
    if (this.fired || this.deps.isDestroyed()) return;
    this.disarm();
    this.armed = true;
    this.schedule();
  }

  private schedule(): void {
    const video = this.deps.video();
    if (!video.paused && !video.ended && !(typeof document !== 'undefined' && document.hidden)) {
      this.startTimer();
      return;
    }
    this.waitForPlayback();
  }

  private waitForPlayback(): void {
    if (this.waitingForPlayback || !this.armed) return;
    this.waitingForPlayback = true;
    const video = this.deps.video();
    video.addEventListener('play', this.onPlayback);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.onPlayback);
    }
  }

  private startTimer(): void {
    this.armed = false;
    this.timer = window.setTimeout(() => {
      this.timer = undefined;
      if (this.deps.isDestroyed() || this.fired) return;
      if (!this.deps.hasRenderer()) return;
      if (this.deps.video().getAttribute(ANIME4K_APPLIED_ATTR) !== 'true') return;
      if (this.deps.isCanvasVisible()) return;
      const video = this.deps.video();
      if (video.paused || video.ended || (typeof document !== 'undefined' && document.hidden)) {
        this.armed = true;
        this.waitForPlayback();
        return;
      }
      this.fired = true;
      log.warn('[Anime4K] First frame never presented; restarting enhancement once.');
      void this.deps.stopEnhancement()
        .then(() => { if (!this.deps.isDestroyed()) return this.deps.startEnhancement(); })
        .catch(error => {
          log.warn('[Anime4K] First-frame watchdog restart failed:', error);
        });
    }, 8000);
  }

  public disarm(): void {
    this.armed = false;
    this.waitingForPlayback = false;
    const video = this.deps.video();
    video.removeEventListener('play', this.onPlayback);
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.onPlayback);
    }
    if (this.timer !== undefined) {
      window.clearTimeout(this.timer);
      this.timer = undefined;
    }
  }
}
