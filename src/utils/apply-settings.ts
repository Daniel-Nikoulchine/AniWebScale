import type { Anime4KWebExtSettings, LocalSettings } from '../types';
import { settingsUpdatedMessage } from '../shared/runtime-messages';
import { parseStatusResponse } from '../shared/runtime-messages';
import { saveLocalSettings, saveSettings } from './settings';
import { patchSiteSettings, saveSiteSettings, removeSiteSettings } from './site-settings';

export type SettingsApplyResult = 'applied' | 'saved-not-applied' | 'failed';

export type SettingsUpdate = Partial<Anime4KWebExtSettings>;

export interface SettingsApplyOptions {
  local?: Partial<LocalSettings>;
  siteOrigin?: string | null;
}

let applyChain: Promise<unknown> = Promise.resolve();

export function applySettings(
  update: SettingsUpdate,
  options: SettingsApplyOptions = {},
): Promise<SettingsApplyResult> {
  const result = applyChain.then(
    () => applySettingsNow(update, options),
    () => applySettingsNow(update, options),
  );
  applyChain = result.then(() => undefined, () => undefined);
  return result;
}

async function applySettingsNow(
  update: SettingsUpdate,
  options: SettingsApplyOptions,
): Promise<SettingsApplyResult> {
  try {
    if (options.siteOrigin) {
      await patchSiteSettings(options.siteOrigin, update);
      await saveSettings({ extensionEnabled: update.extensionEnabled, statsEnabled: update.statsEnabled,
        autoFullscreenEnabled: update.autoFullscreenEnabled });
    } else await saveSettings(update);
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
    const status = parseStatusResponse(response);
    return status.ok ? 'applied' : 'saved-not-applied';
  } catch {
    return 'saved-not-applied';
  }
}

export async function applySiteProfileToggle(
  url: string,
  enabled: boolean,
  settings: SettingsUpdate,
): Promise<SettingsApplyResult> {
  try {
    if (enabled) await saveSiteSettings(url, settings);
    else await removeSiteSettings(url);
  } catch {
    return 'failed';
  }
  return notifySettingsApplied();
}
