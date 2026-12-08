import type { Anime4KWebExtSettings, LocalSettings } from '../types';
import { parseSettingsUpdatedResponse, settingsUpdatedMessage } from '../shared/runtime-messages';
import { normalizeSettingChange, saveLocalSettings, saveSettings, SETTINGS_SCHEMA } from './settings';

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
  listener: (settings: Partial<Anime4KWebExtSettings>) => void,
): () => void {
  const handler = (changes: Record<string, chrome.storage.StorageChange>, areaName: string): void => {
    if (!shouldApplySettingsChange(changes, areaName)) return;
    const settings: Partial<Anime4KWebExtSettings> = {};
    for (const key of Object.keys(SETTINGS_SCHEMA) as (keyof Anime4KWebExtSettings)[]) {
      const change = changes[key];
      if (!change) continue;
      const value = normalizeSettingChange(key, change.newValue);
      if (value !== undefined) {
        (settings as Record<string, unknown>)[key] = value;
      }
    }
    listener(settings);
  };
  chrome.storage.onChanged.addListener(handler);
  return () => chrome.storage.onChanged.removeListener(handler);
}

export type ThemeMode = 'light' | 'dark' | 'auto';
export type UiLanguage = 'auto' | 'en' | 'de';

export const THEME_MODES = ['light', 'dark', 'auto'] as const;
export const UI_LANGUAGES = ['auto', 'en', 'de'] as const;

export const DEFAULT_THEME: ThemeMode = 'auto';
export const DEFAULT_UI_LANGUAGE: UiLanguage = 'auto';

export function isThemeMode(value: unknown): value is ThemeMode {
  return typeof value === 'string' && (THEME_MODES as readonly string[]).includes(value);
}

export function isUiLanguage(value: unknown): value is UiLanguage {
  return typeof value === 'string' && (UI_LANGUAGES as readonly string[]).includes(value);
}

export function readTheme(stored: Record<string, unknown>): ThemeMode {
  return isThemeMode(stored.theme) ? stored.theme : DEFAULT_THEME;
}

export function readUiLanguage(stored: Record<string, unknown>): UiLanguage {
  return isUiLanguage(stored.uiLanguage) ? stored.uiLanguage : DEFAULT_UI_LANGUAGE;
}

export function readVerboseLogging(stored: Record<string, unknown>): boolean {
  return stored.verboseLogging === true;
}

export type SettingsApplyResult = 'applied' | 'saved-not-applied' | 'failed';

export type SettingsUpdate = Partial<Anime4KWebExtSettings>;

export interface SettingsApplyOptions {
  local?: Partial<LocalSettings>;
}

let applyChain: Promise<unknown> = Promise.resolve();

function runSerialized(work: () => Promise<SettingsApplyResult>): Promise<SettingsApplyResult> {
  const result = applyChain.then(work, work);
  applyChain = result.then(() => undefined, () => undefined);
  return result;
}

export function applySettings(
  update: SettingsUpdate,
  options: SettingsApplyOptions = {},
): Promise<SettingsApplyResult> {
  return runSerialized(() => applySettingsNow(update, options));
}

async function applySettingsNow(
  update: SettingsUpdate,
  options: SettingsApplyOptions,
): Promise<SettingsApplyResult> {
  try {
    await saveSettings(update);
    const extraLocal = options.local ?? {};
    if (Object.keys(extraLocal).length > 0) await saveLocalSettings(extraLocal);
  } catch {
    return 'failed';
  }

  return notifySettingsApplied();
}

export async function notifySettingsApplied(): Promise<SettingsApplyResult> {
  try {
    const response = await chrome.runtime.sendMessage(settingsUpdatedMessage());
    const status = parseSettingsUpdatedResponse(response);
    return status.ok && status.applied === true ? 'applied' : 'saved-not-applied';
  } catch {
    return 'saved-not-applied';
  }
}
