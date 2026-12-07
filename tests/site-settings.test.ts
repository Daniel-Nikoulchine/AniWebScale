import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getPageSettings, getSiteSettings, saveSiteSettings, patchSiteSettings, removeSiteSettings, listSiteProfiles, siteProfileKey, createSiteProfileWriter } from '../src/utils/site-settings';
import { parseRuntimeRequest } from '../src/shared/runtime-messages';
import { shouldApplySettingsChange } from '../src/utils/settings-change';
import { createBackgroundRouter } from '../src/background/router';
import { DEFAULT_SETTINGS } from '../src/utils/settings';

let storage: Record<string, unknown>;
beforeEach(() => {
  storage = { ...DEFAULT_SETTINGS, mode: 'A', quality: 'VL' };
  const writer = createSiteProfileWriter();
  vi.stubGlobal('chrome', {
    runtime: { sendMessage: vi.fn(async request => {
      const parsed = parseRuntimeRequest(request);
      if (parsed.kind === 'message' && parsed.message.type === 'SITE_PROFILE_CHANGE') return writer(parsed.message.change);
      return { origin: 'https://anime.example' };
    }) },
    storage: { local: {
      get: async (keys: string[] | string | null) => keys === null ? { ...storage } : Object.fromEntries((typeof keys === 'string' ? [keys] : keys).map(key => [key, storage[key]])),
      set: async (values: Record<string, unknown>) => { Object.assign(storage, values); },
      remove: async (keys: string | string[]) => { for (const key of typeof keys === 'string' ? [keys] : keys) delete storage[key]; },
    } },
  });
});
afterEach(() => vi.unstubAllGlobals());

describe('website image settings', () => {
  it('uses global defaults until a website is remembered, and restores them on deletion', async () => {
    expect((await getSiteSettings('https://anime.example/watch/1')).mode).toBe('A');
    await saveSiteSettings('https://anime.example/watch/1', { mode: 'C', extensionEnabled: false, statsEnabled: true });
    expect(await getSiteSettings('https://anime.example/watch/2')).toMatchObject({ mode: 'C', quality: 'VL', extensionEnabled: true, statsEnabled: false });
    expect((await getSiteSettings('https://other.example')).mode).toBe('A');
    expect(storage.mode).toBe('A');
    await removeSiteSettings('https://anime.example');
    expect((await getSiteSettings('https://anime.example')).mode).toBe('A');
  });

  it('keeps concurrent writes to different origins independent', async () => {
    await Promise.all([saveSiteSettings('https://a.example', { mode: 'B' }), saveSiteSettings('https://b.example', { mode: 'C' })]);
    expect((await listSiteProfiles()).map(profile => [profile.origin, profile.settings.mode])).toEqual([['https://a.example', 'B'], ['https://b.example', 'C']]);
  });

  it('merges simultaneous changes to different fields on the same website', async () => {
    await saveSiteSettings('https://anime.example', { mode: 'A' });
    await Promise.all([patchSiteSettings('https://anime.example', { mode: 'B' }), patchSiteSettings('https://anime.example', { quality: 'UL' })]);
    expect(await getSiteSettings('https://anime.example')).toMatchObject({ mode: 'B', quality: 'UL' });
  });

  it('does not recreate a deleted profile when a delayed save arrives', async () => {
    await saveSiteSettings('https://anime.example', { mode: 'B' });
    await removeSiteSettings('https://anime.example');
    await patchSiteSettings('https://anime.example', { mode: 'C' });
    expect(await listSiteProfiles()).toEqual([]);
    expect((await getSiteSettings('https://anime.example')).mode).toBe('A');
  });

  it('validates stored fields and prevents site data from overriding global flags', async () => {
    storage[siteProfileKey('https://anime.example')] = { mode: 'B', quality: 'INVALID', backend: 'arbitrary', extensionEnabled: false, statsEnabled: true };
    expect(await getSiteSettings('https://anime.example')).toMatchObject({ mode: 'B', quality: 'VL', backend: 'auto', extensionEnabled: true, statsEnabled: false });
  });

  it('uses the trusted top-level website for a cross-origin player', async () => {
    await saveSiteSettings('https://anime.example', { mode: 'C' });
    await saveSiteSettings('https://player.example', { mode: 'B' });
    vi.stubGlobal('location', { href: 'https://player.example/embed' });
    expect((await getPageSettings()).mode).toBe('C');
    expect(shouldApplySettingsChange({ [siteProfileKey('https://anime.example')]: { newValue: {} } }, 'local')).toBe(true);
  });

  it('rejects non-web origins', () => {
    expect(() => siteProfileKey('chrome://extensions')).toThrow('HTTP(S)');
  });

  it('does not trust an origin supplied by the requesting iframe', async () => {
    const router = createBackgroundRouter({} as never);
    expect(await router({ type: 'SETTINGS_CONTEXT', origin: 'https://attacker.example' }, { tab: { url: 'https://anime.example/watch' }, url: 'https://player.example/embed', frameId: 7 } as chrome.runtime.MessageSender)).toEqual({ origin: 'https://anime.example' });
  });
});
