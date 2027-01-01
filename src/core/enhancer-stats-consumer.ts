import type { Anime4KWebExtSettings, RenderStats } from '../types';
import { calculateAutoTargetDimensions } from '../shared/presets';
import { getEffectsForPreset } from '../utils/settings';
import { RealEsrganAutoCap, type RealEsrganCapHeight } from '../shared/realesrgan-auto-cap';
import { formatRealEsrganError, REALESRGAN_ERROR_CODES } from '../shared/realesrgan-error-codes';
import { pipelineSettingsChanged } from '../utils/settings-change';
import { log } from '../utils/logger';
import { AUTO_TARGET_REFRESH_DELAY_MS } from './video-enhancer-shared';
import type { EnhancerTransition } from './enhancer-transition';

interface EnhancerStatsConsumerDeps {
  transitions: EnhancerTransition;
  settings: () => Anime4KWebExtSettings | null;
  video: () => HTMLVideoElement;
  isDestroyed: () => boolean;
  setOverlayStats: (stats: RenderStats | null) => void;
  sizeCanvas: (width: number, height: number) => boolean;
  onRendererError: (error: Error) => Promise<void>;
}

export class EnhancerStatsConsumer {
  private stats: RenderStats | null = null;
  private cap: RealEsrganAutoCap | null = null;
  private refreshTimer: number | undefined = undefined;

  constructor(private readonly deps: EnhancerStatsConsumerDeps) {}

  get lastStats(): RenderStats | null {
    return this.stats;
  }

  get effectiveAutoCap(): RealEsrganCapHeight | null {
    const limit = this.deps.transitions.renderer?.realesrganCapLimit;
    const cap = this.cap?.effectiveCap;
    if (limit == null) return cap ?? null;
    const requested = cap ?? this.deps.settings()?.realesrganCapHeight;
    return requested && requested < limit ? requested : limit;
  }

  handleStats(stats: RenderStats): void {
    this.stats = stats;
    if (this.deps.settings()?.statsEnabled) this.deps.setOverlayStats(stats);
    else this.deps.setOverlayStats(null);
    this.feedAutoCap(stats);
  }

  applyStatsSettings(settings: Anime4KWebExtSettings, previous: Anime4KWebExtSettings | null = null): void {
    if (!previous || previous.statsEnabled !== settings.statsEnabled) {
      this.deps.setOverlayStats(settings.statsEnabled ? this.stats : null);
    }
    if (pipelineSettingsChanged(previous, settings)) {
      if (settings.mode === 'REALESRGAN') this.cap?.reset(settings.realesrganCapHeight, performance.now());
      else this.cap = null;
    }
  }

  scheduleAutoTargetUpdate(): void {
    if (this.deps.transitions.renderer === null || this.deps.isDestroyed()) return;
    if (this.refreshTimer) window.clearTimeout(this.refreshTimer);
    this.refreshTimer = window.setTimeout(() => {
      this.refreshTimer = undefined;
      void this.deps.transitions.enqueue(() => this.refreshAutoTarget());
    }, AUTO_TARGET_REFRESH_DELAY_MS);
  }

  clearAutoTargetUpdate(): void {
    if (this.refreshTimer) {
      window.clearTimeout(this.refreshTimer);
      this.refreshTimer = undefined;
    }
  }

  private feedAutoCap(stats: RenderStats): void {
    const settings = this.deps.settings();
    if (settings?.mode !== 'REALESRGAN' || this.deps.transitions.renderer === null) return;
    this.cap ??= new RealEsrganAutoCap(settings.realesrganCapHeight);
    const step = this.cap.onStats({
      warning: stats.warning,
      inferMs: stats.realesrgan?.inferMs ?? null,
      frameBudgetMs: stats.frameBudgetMs ?? null,
      now: performance.now(),
      enhancedFps: stats.realesrgan?.enhancedFps ?? null,
      presentationFps: stats.fps,
    }, this.deps.transitions.renderer.realesrganCapLimit);
    if (step !== null) void this.deps.transitions.enqueue(() => this.applyAutoCapStep(step));
  }

  private async applyAutoCapStep(cap: RealEsrganCapHeight): Promise<void> {
    const renderer = this.deps.transitions.renderer;
    const settings = this.deps.settings();
    if (this.deps.isDestroyed() || !renderer || !settings || settings.mode !== 'REALESRGAN') return;
    if (!this.cap || this.effectiveAutoCap !== cap) return;
    const targetDimensions = calculateAutoTargetDimensions(this.deps.video());
    this.deps.sizeCanvas(targetDimensions.width, targetDimensions.height);
    try {
      await renderer.updateConfiguration({
        effects: getEffectsForPreset(settings.mode, settings.quality, cap),
        targetDimensions,
      });
    } catch (error) {
      this.cap?.reset(settings.realesrganCapHeight, performance.now());
      if (!this.deps.isDestroyed() && this.deps.transitions.renderer === renderer) {
        await this.deps.onRendererError(error as Error);
      }
      return;
    }
    log.info(formatRealEsrganError(REALESRGAN_ERROR_CODES.AUTO_CAP_STEP,
      `RealESRGAN auto-cap -> ${cap}p (sustained ${cap < settings.realesrganCapHeight ? 'overload' : 'headroom'})`));
  }

  private async refreshAutoTarget(): Promise<void> {
    const renderer = this.deps.transitions.renderer;
    const settings = this.deps.settings();
    if (!renderer || !settings || this.deps.isDestroyed()) return;
    const targetDimensions = calculateAutoTargetDimensions(this.deps.video());
    if (!this.deps.sizeCanvas(targetDimensions.width, targetDimensions.height)) return;
    try {
      await renderer.updateConfiguration({
        effects: getEffectsForPreset(settings.mode, settings.quality, this.cap?.effectiveCap ?? settings.realesrganCapHeight),
        targetDimensions,
      });
    } catch (error) {
      if (!this.deps.isDestroyed() && this.deps.transitions.renderer === renderer) {
        await this.deps.onRendererError(error as Error);
      }
    }
  }

  release(): void {
    this.cap = null;
    this.stats = null;
  }
}
