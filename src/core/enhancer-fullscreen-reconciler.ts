import { ANIME4K_FULLSCREEN_AUTO_ATTR } from '../constants';
import type { Anime4KWebExtSettings } from '../types';
import { isProcessingEnabled } from '../shared/presets';
import { fullscreenContext } from './fullscreen-context';

export const FULLSCREEN_RECONCILE_DELAY_MS = 90;
export const FULLSCREEN_RECONCILE_IMMEDIATE_MS = 0;
export const FULLSCREEN_RECONCILE_RETRY_MS = 250;

export interface FullscreenReconcilerContext {
  isDestroyed(): boolean;
  getVideo(): HTMLVideoElement;
  getSettings(): Anime4KWebExtSettings | null;
  setSettings(settings: Anime4KWebExtSettings): void;
  loadSettings(): Promise<Anime4KWebExtSettings>;
  hasRenderer(): boolean;
  isNativeActive(): boolean;
  isStarting(): boolean;
  hasActiveFallback(): boolean;
  hasPendingFallback(): boolean;
  enterLayout(): void;
  exitLayout(): void;
  start(settings: Anime4KWebExtSettings): Promise<void>;
  stop(): Promise<void>;
  beginReconcile(): number;
  isReconcileCurrent(token: number): boolean;
  enqueue(operation: () => Promise<void>): Promise<void>;
}

export function shouldMarkAutoFullscreen(settings: Anime4KWebExtSettings | null): boolean {
  return settings !== null
    && settings.autoFullscreenEnabled
    && isProcessingEnabled(settings.mode, settings.frameGenerationEnabled);
}

export class FullscreenReconciler {
  private debounceTimer?: number;
  private automaticSession = false;
  private nativeRetryBlocked = false;

  constructor(private readonly ctx: FullscreenReconcilerContext) {}

  get isAutomaticSession(): boolean {
    return this.automaticSession;
  }

  resetAutomaticSession(): void {
    this.automaticSession = false;
  }

  blockAutoRetry(): void {
    this.nativeRetryBlocked = true;
  }

  applyMarker(settings: Anime4KWebExtSettings | null): void {
    if (shouldMarkAutoFullscreen(settings) && !this.ctx.isDestroyed()) {
      this.ctx.getVideo().setAttribute(ANIME4K_FULLSCREEN_AUTO_ATTR, 'true');
    } else {
      this.ctx.getVideo().removeAttribute(ANIME4K_FULLSCREEN_AUTO_ATTR);
    }
  }

  schedule(delay = FULLSCREEN_RECONCILE_DELAY_MS): void {
    if (this.ctx.isDestroyed()) return;
    const revision = this.ctx.beginReconcile();
    if (this.debounceTimer) window.clearTimeout(this.debounceTimer);
    this.debounceTimer = window.setTimeout(() => {
      this.debounceTimer = undefined;
      void this.ctx.enqueue(() => this.reconcile(revision));
    }, delay);
  }

  clearDebounce(): void {
    if (this.debounceTimer) {
      window.clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
  }

  get hasPendingReconcile(): boolean {
    return this.debounceTimer !== undefined;
  }

  async reconcile(revision: number): Promise<void> {
    if (this.ctx.isDestroyed() || !this.ctx.isReconcileCurrent(revision)) return;
    if (!this.ctx.getVideo().isConnected) return;
    let settings: Anime4KWebExtSettings;
    try {
      settings = this.ctx.getSettings() ?? await this.ctx.loadSettings();
    } catch (error) {
      console.info('[Anime4K] Could not load settings for fullscreen reconcile:', error instanceof Error ? error.message : String(error));
      return;
    }
    if (this.ctx.isDestroyed() || !this.ctx.isReconcileCurrent(revision)) return;
    this.ctx.setSettings(settings);
    const processingEnabled = isProcessingEnabled(settings.mode, settings.frameGenerationEnabled);
    this.applyMarker(settings);
    const preferredFullscreenVideo = this.isPreferredFullscreenVideo();
    const explicitContext = fullscreenContext.hasContext(this.ctx.getVideo());
    const playerFullscreenSignal = fullscreenContext.hasPlayerSignal(this.ctx.getVideo());
    if (!explicitContext && !playerFullscreenSignal) this.nativeRetryBlocked = false;
    const shouldRun = processingEnabled
      && preferredFullscreenVideo
      && (explicitContext || playerFullscreenSignal)
      && !this.nativeRetryBlocked;

    if (shouldRun) {
      if (this.ctx.hasRenderer() || this.ctx.isNativeActive()) this.ctx.enterLayout();
      if (settings.autoFullscreenEnabled
          && !this.ctx.hasRenderer() && !this.ctx.isNativeActive() && !this.ctx.isStarting()
          && !this.ctx.hasActiveFallback()) {
        this.ctx.enterLayout();
        this.automaticSession = true;
        await this.ctx.start(settings);
        if (!this.ctx.hasRenderer() && !this.ctx.isNativeActive()) {
          this.automaticSession = false;
          this.ctx.exitLayout();
        }
      }
      return;
    }

    if (this.automaticSession || this.ctx.hasRenderer() || this.ctx.isNativeActive()
        || this.ctx.isStarting() || this.ctx.hasPendingFallback()) {
      this.automaticSession = false;
      await this.ctx.stop();
    }
  }

  private isPreferredFullscreenVideo(): boolean {
    return fullscreenContext.preferredVideo() === this.ctx.getVideo();
  }
}
