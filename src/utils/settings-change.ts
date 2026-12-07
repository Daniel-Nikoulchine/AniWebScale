import type { Anime4KWebExtSettings } from '../types';
import { SETTINGS_SCHEMA } from './settings';

export function pipelineSettingsChanged(
  previous: Anime4KWebExtSettings | null,
  next: Anime4KWebExtSettings,
): boolean {
  return !previous || previous.mode !== next.mode
    || previous.quality !== next.quality
    || previous.backend !== next.backend
    || previous.frameGenerationEnabled !== next.frameGenerationEnabled
    || previous.realesrganCapHeight !== next.realesrganCapHeight;
}

export const RENDER_SETTING_KEYS = new Set<string>(Object.keys(SETTINGS_SCHEMA));

export function shouldApplySettingsChange(
  changes: Record<string, unknown>,
  areaName: string,
): boolean {
  return areaName === 'local' && containsRenderSettingChange(changes);
}

export function containsRenderSettingChange(changes: Record<string, unknown>): boolean {
  return Object.keys(changes).some(key => RENDER_SETTING_KEYS.has(key));
}

export function subscribeRenderSettings(
  listener: (changes: Record<string, chrome.storage.StorageChange>) => void,
): () => void {
  const handler = (changes: Record<string, chrome.storage.StorageChange>, areaName: string): void => {
    if (shouldApplySettingsChange(changes, areaName)) listener(changes);
  };
  chrome.storage.onChanged.addListener(handler);
  return () => chrome.storage.onChanged.removeListener(handler);
}
