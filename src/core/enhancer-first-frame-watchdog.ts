import { ANIME4K_APPLIED_ATTR } from '../constants';
import { log } from '../utils/logger';

interface EnhancerFirstFrameWatchdogDeps {
  isDestroyed: () => boolean;
  isNativeActive: () => boolean;
  hasRenderer: () => boolean;
  video: () => HTMLVideoElement;
  isCanvasVisible: () => boolean;
  stopEnhancement: () => Promise<void>;
  startEnhancement: () => Promise<void>;
}

export class EnhancerFirstFrameWatchdog {
  private timer: number | undefined = undefined;
  private fired = false;

  constructor(private readonly deps: EnhancerFirstFrameWatchdogDeps) {}

  public arm(): void {
    if (this.fired || this.deps.isDestroyed()) return;
    this.disarm();
    this.timer = window.setTimeout(() => {
      this.timer = undefined;
      if (this.deps.isDestroyed() || this.fired) return;
      if (this.deps.isNativeActive()) return;
      if (!this.deps.hasRenderer()) return;
      if (this.deps.video().getAttribute(ANIME4K_APPLIED_ATTR) !== 'true') return;
      if (this.deps.isCanvasVisible()) return;
      const video = this.deps.video();
      if (video.paused || video.ended || document.hidden) {
        this.arm();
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
    if (this.timer !== undefined) {
      window.clearTimeout(this.timer);
      this.timer = undefined;
    }
  }
}
