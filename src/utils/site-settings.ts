import type { Anime4KWebExtSettings } from '../types';
import { parseHttpOrigin } from '../shared/native-session-messages';
import { parseSiteSettings, pickSiteSettings, type SiteImageSettings, type SiteProfileChange } from '../shared/site-profile';
import { createAsyncSerializer } from '../shared/async-serializer';
import { getSettings } from './settings';
import { SITE_PROFILE_PREFIX } from './settings-change';

export function siteProfileKey(url: string): string {
  const origin = parseHttpOrigin(url);
  if (!origin) throw new Error('Website profiles require an HTTP(S) origin.');
  return SITE_PROFILE_PREFIX + origin;
}

export async function getSiteProfile(url: string): Promise<Partial<SiteImageSettings> | null> {
  const key = siteProfileKey(url);
  return parseSiteSettings((await chrome.storage.local.get([key]))[key]);
}

export async function getSiteSettings(url: string | null | undefined): Promise<Anime4KWebExtSettings> {
  const global = await getSettings();
  const origin = parseHttpOrigin(url);
  return origin ? { ...global, ...await getSiteProfile(origin) } : global;
}

export async function getPageSettings(): Promise<Anime4KWebExtSettings> {
  let origin: string | null = null;
  try {
    const reply: unknown = await chrome.runtime.sendMessage({ type: 'SETTINGS_CONTEXT' });
    if (reply && typeof reply === 'object' && 'origin' in reply) origin = parseHttpOrigin(reply.origin);
  } catch { void 0; }
  if (!origin && typeof window !== 'undefined' && window.top === window) origin = parseHttpOrigin(location.href);
  return getSiteSettings(origin);
}

export async function listSiteProfiles(): Promise<Array<{ origin: string; settings: Partial<SiteImageSettings> }>> {
  const stored = await chrome.storage.local.get(null);
  return Object.entries(stored).flatMap(([key, value]) => {
    if (!key.startsWith(SITE_PROFILE_PREFIX)) return [];
    const origin = parseHttpOrigin(key.slice(SITE_PROFILE_PREFIX.length));
    const settings = parseSiteSettings(value);
    return origin && key === siteProfileKey(origin) && settings ? [{ origin, settings }] : [];
  }).sort((a, b) => a.origin.localeCompare(b.origin));
}


async function changeSiteProfile(change: SiteProfileChange): Promise<void> {
  const reply: unknown = await chrome.runtime.sendMessage({ type: 'SITE_PROFILE_CHANGE', change });
  if (!reply || typeof reply !== 'object' || !('ok' in reply) || reply.ok !== true) {
    throw new Error('Could not save website settings.');
  }
}

export function saveSiteSettings(url: string, settings: Partial<Anime4KWebExtSettings>): Promise<void> {
  return changeSiteProfile({ kind: 'enable', origin: parseHttpOrigin(url) ?? '', settings: parseSiteSettings(settings) ?? {} });
}

export function patchSiteSettings(url: string, settings: Partial<Anime4KWebExtSettings>): Promise<void> {
  return changeSiteProfile({ kind: 'patch', origin: parseHttpOrigin(url) ?? '', settings: parseSiteSettings(settings) ?? {} });
}

export function removeSiteSettings(url: string): Promise<void> {
  return changeSiteProfile({ kind: 'remove', origin: parseHttpOrigin(url) ?? '' });
}

export function clearSiteProfiles(): Promise<void> {
  return changeSiteProfile({ kind: 'clear' });
}

export function createSiteProfileWriter(): (change: SiteProfileChange) => Promise<{ ok: true }> {
  const serialized = createAsyncSerializer();
  return change => serialized(async () => {
    if (change.kind === 'clear') {
      const stored = await chrome.storage.local.get(null);
      const keys = Object.keys(stored).filter(key => key.startsWith(SITE_PROFILE_PREFIX));
      if (keys.length) await chrome.storage.local.remove(keys);
    } else if (change.kind === 'remove') {
      await chrome.storage.local.remove(siteProfileKey(change.origin));
    } else {
      const existing = await getSiteProfile(change.origin);
      if (change.kind === 'enable' && existing) return { ok: true };
      if (change.kind === 'patch' && !existing) return { ok: true };
      const values = { ...pickSiteSettings(await getSiteSettings(change.origin)), ...change.settings };
      await chrome.storage.local.set({ [siteProfileKey(change.origin)]: values });
    }
    return { ok: true };
  });
}
