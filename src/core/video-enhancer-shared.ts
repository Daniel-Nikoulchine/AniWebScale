import type { Anime4KWebExtSettings } from '../types';
import { isProcessingEnabled } from '../shared/presets';

export const FULLSCREEN_RECONCILE_DELAY_MS = 90;
export const FULLSCREEN_RECONCILE_IMMEDIATE_MS = 0;
export const FULLSCREEN_RECONCILE_RETRY_MS = 250;

export const AUTO_TARGET_REFRESH_DELAY_MS = 150;

export interface NativeSessionEnded {
  message: string | null;
}

export function shouldMarkAutoFullscreen(settings: Anime4KWebExtSettings | null): boolean {
  return settings !== null
    && isProcessingEnabled(settings.mode, settings.frameGenerationEnabled);
}