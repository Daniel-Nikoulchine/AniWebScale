import type { Anime4KWebExtSettings } from '../types';
import { isEnhancementMode, isQualityTier } from './presets';
import { isRealEsrganCapHeight } from './realesrgan-auto-cap';

export type SiteImageSettings = Pick<Anime4KWebExtSettings,
  'mode' | 'quality' | 'backend' | 'frameGenerationEnabled' | 'realesrganCapHeight'>;

export function pickSiteSettings(settings: Anime4KWebExtSettings): SiteImageSettings {
  const { mode, quality, backend, frameGenerationEnabled, realesrganCapHeight } = settings;
  return { mode, quality, backend, frameGenerationEnabled, realesrganCapHeight };
}

export function parseSiteSettings(value: unknown): Partial<SiteImageSettings> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const result: Partial<SiteImageSettings> = {};
  if ('mode' in value && isEnhancementMode(value.mode)) result.mode = value.mode;
  if ('quality' in value && isQualityTier(value.quality)) result.quality = value.quality;
  if ('backend' in value && (value.backend === 'auto' || value.backend === 'webgpu' || value.backend === 'native')) result.backend = value.backend;
  if ('frameGenerationEnabled' in value && typeof value.frameGenerationEnabled === 'boolean') result.frameGenerationEnabled = value.frameGenerationEnabled;
  if ('realesrganCapHeight' in value && isRealEsrganCapHeight(value.realesrganCapHeight)) result.realesrganCapHeight = value.realesrganCapHeight;
  return Object.keys(result).length ? result : null;
}


export type SiteProfileChange =
  | { kind: 'enable' | 'patch'; origin: string; settings: Partial<SiteImageSettings> }
  | { kind: 'remove'; origin: string }
  | { kind: 'clear' };
