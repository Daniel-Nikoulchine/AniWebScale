import type { Anime4KWebExtSettings, RenderStats } from '../types';
import { calculateAutoTargetDimensions } from '../shared/presets';
import { getEffectsForPreset } from '../utils/settings';
import { pipelineSettingsChanged } from '../utils/settings-change';
import { RealEsrganAutoCap, type RealEsrganCapHeight } from '../shared/realesrgan-auto-cap';
import { formatRealEsrganError, REALESRGAN_ERROR_CODES } from '../shared/realesrgan-error-codes';
import { createRenderStatsTap } from './render-stats-tap';
import type { Renderer } from './renderer';

export const AUTO_TARGET_REFRESH_DELAY_MS = 150;

export interface StatsConsumerContext {
  isDestroyed(): boolean;
  getSettings(): Anime4KWebExtSettings | null;
  getRenderer(): Renderer | null;
  isWebGPUActive(): boolean;
  getVideo(): HTMLVideoElement;
  getCanvas(): HTMLCanvasElement;
  setOverlayStats(stats: RenderStats | null): void;
  enqueue(operation: () => Promise<void>): Promise<void>;
  onRendererError(error: Error): Promise<void>;
}

export class EnhancerStatsConsumer {
  private readonly statsTap = createRenderStatsTap();
  private autoCap: RealEsrganAutoCap | null = null;
  private targetUpdateTimer?: number;
  private lastStats: RenderStats | null = null;

  constructor(private readonly ctx: StatsConsumerContext) {
    this.statsTap.subscribe(stats => {
      if (this.ctx.getSettings()?.statsEnabled) this.ctx.setOverlayStats(stats);
      else this.ctx.setOverlayStats(null);
    });
    this.statsTap.subscribe(stats => this.feedAutoCap(stats));
  }

  get lastRenderedStats(): RenderStats | null {
    return this.lastStats;
  }

  get effectiveAutoCap(): RealEsrganCapHeight | null {
    return this.autoCap?.effectiveCap ?? null;
  }

  handleStats(stats: RenderStats): void {
    this.lastStats = stats;
    this.statsTap.emit(stats);
  }

  applySettings(settings: Anime4KWebExtSettings, previous: Anime4KWebExtSettings | null = null): void {
    this.ctx.setOverlayStats(settings.statsEnabled ? this.lastStats : null);
    if (pipelineSettingsChanged(previous, settings)) {
      if (settings.mode === 'REALESRGAN') this.autoCap?.reset(settings.realesrganCapHeight, performance.now());
      else this.autoCap = null;
    }
  }

  releaseResources(): void {
    this.autoCap = null;
    this.lastStats = null;
  }

  scheduleTargetUpdate(): void {
    if (!this.ctx.getRenderer() || this.ctx.isDestroyed()) return;
    if (this.targetUpdateTimer) window.clearTimeout(this.targetUpdateTimer);
    this.targetUpdateTimer = window.setTimeout(() => void this.refreshAutoTarget(), AUTO_TARGET_REFRESH_DELAY_MS);
  }

  clearTargetUpdate(): void {
    if (this.targetUpdateTimer) {
      window.clearTimeout(this.targetUpdateTimer);
      this.targetUpdateTimer = undefined;
    }
  }

  private feedAutoCap(stats: RenderStats): void {
    const settings = this.ctx.getSettings();
    if (settings?.mode !== 'REALESRGAN' || !this.ctx.getRenderer() || !this.ctx.isWebGPUActive()) return;
    this.autoCap ??= new RealEsrganAutoCap(settings.realesrganCapHeight);
    const step = this.autoCap.onStats({
      warning: stats.warning,
      inferMs: stats.realesrgan?.inferMs ?? null,
      frameBudgetMs: stats.frameBudgetMs ?? null,
      now: performance.now(),
    });
    if (step !== null) void this.ctx.enqueue(() => this.applyAutoCapStep(step));
  }

  private async applyAutoCapStep(cap: RealEsrganCapHeight): Promise<void> {
    const renderer = this.ctx.getRenderer();
    const settings = this.ctx.getSettings();
    if (this.ctx.isDestroyed() || !renderer || !settings || settings.mode !== 'REALESRGAN') return;
    if (!this.autoCap || this.autoCap.effectiveCap !== cap) return;
    const targetDimensions = calculateAutoTargetDimensions(this.ctx.getVideo());
    const canvas = this.ctx.getCanvas();
    if (canvas.width !== targetDimensions.width || canvas.height !== targetDimensions.height) {
      canvas.width = targetDimensions.width;
      canvas.height = targetDimensions.height;
    }
    try {
      await renderer.updateConfiguration({
        effects: getEffectsForPreset(settings.mode, settings.quality, cap),
        targetDimensions,
        frameGenerationEnabled: settings.frameGenerationEnabled,
      });
    } catch (error) {
      this.autoCap?.reset(settings.realesrganCapHeight, performance.now());
      if (!this.ctx.isDestroyed() && this.ctx.getRenderer() === renderer) {
        await this.ctx.onRendererError(error as Error);
      }
      return;
    }
    console.info(formatRealEsrganError(REALESRGAN_ERROR_CODES.AUTO_CAP_STEP,
      `RealESRGAN auto-cap -> ${cap}p (sustained ${cap < settings.realesrganCapHeight ? 'overload' : 'headroom'})`));
  }

  private async refreshAutoTarget(): Promise<void> {
    const renderer = this.ctx.getRenderer();
    const settings = this.ctx.getSettings();
    if (!renderer || !settings || this.ctx.isDestroyed()) return;
    const targetDimensions = calculateAutoTargetDimensions(this.ctx.getVideo());
    const canvas = this.ctx.getCanvas();
    if (canvas.width === targetDimensions.width && canvas.height === targetDimensions.height) return;
    try {
      await renderer.updateConfiguration({
        effects: getEffectsForPreset(settings.mode, settings.quality, this.effectiveAutoCap ?? settings.realesrganCapHeight),
        targetDimensions,
        frameGenerationEnabled: settings.frameGenerationEnabled,
      });
    } catch (error) {
      if (!this.ctx.isDestroyed() && this.ctx.getRenderer() === renderer) {
        await this.ctx.onRendererError(error as Error);
      }
    }
  }
}
