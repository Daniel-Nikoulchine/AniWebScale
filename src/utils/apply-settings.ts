import type { Anime4KWebExtSettings, LocalSettings } from '../types';
import { parseSettingsUpdatedResponse, settingsUpdatedMessage } from '../shared/runtime-messages';
import { saveLocalSettings, saveSettings } from './settings';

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
