import { parseStatusResponse, siteAccessSyncMessage } from './shared/runtime-messages';
import { parseHttpOrigin } from './shared/native-session-messages';
import { SiteAccessRegistration } from './site-access-registration';

function isHttpMatchPattern(pattern: string): boolean {
  return /^https?:\/\/[^/]+\/\*$/.test(pattern);
}

export function sitePatternForUrl(input: string | undefined): string | null {
  const origin = parseHttpOrigin(input);
  if (!origin) return null;
  const url = new URL(origin);
  return `${url.protocol}//${url.hostname}/*`;
}

export function isBroadSitePattern(pattern: string): boolean {
  return /^https?:\/\/\*\/\*$/.test(pattern);
}

export async function getGrantedSitePatterns(): Promise<string[]> {
  const granted = await chrome.permissions.getAll();
  return [...new Set((granted.origins ?? []).filter(isHttpMatchPattern))].sort();
}

export async function removeSiteAccess(input: string | undefined): Promise<boolean> {
  const pattern = sitePatternForUrl(input);
  return pattern ? chrome.permissions.remove({ origins: [pattern] }) : false;
}

export async function removeSiteAccessPatterns(patterns: string[]): Promise<boolean> {
  const origins = [...new Set(patterns.filter(isHttpMatchPattern))];
  return origins.length > 0 ? chrome.permissions.remove({ origins }) : false;
}


export type SiteAccessClassification = 'own' | 'broad' | 'none';

export interface SiteAccessStatus {
  access: SiteAccessClassification;
  covering: string[];
}

export async function describeSiteAccess(input: string | undefined): Promise<SiteAccessStatus | null> {
  const pattern = sitePatternForUrl(input);
  if (!pattern) return null;
  const granted = await getGrantedSitePatterns();
  const protocol = new URL(pattern).protocol;
  const covering = granted.filter(grant => isBroadSitePattern(grant) && grant.startsWith(`${protocol}//`));
  return {
    access: covering.length > 0 ? 'broad'
      : granted.includes(pattern) ? 'own' : 'none',
    covering,
  };
}

async function synchronizeSiteAccess(): Promise<void> {
  const response = await chrome.runtime.sendMessage(siteAccessSyncMessage());
  const status = parseStatusResponse(response);
  if (!status.ok) throw new Error(status.message || 'Site access could not be applied.');
}

export type SiteAccessGrantOutcome = 'injected' | 'reload-required' | 'denied';

export async function getPlayerFrameOrigins(tabId: number): Promise<string[]> {
  try {
    const frames = await chrome.webNavigation.getAllFrames({ tabId });
    if (!frames || frames.length <= 1) return [];

    const top = frames.find(f => f.frameId === 0);
    if (!top?.url) return [];
    const topOrigin = new URL(top.url).origin;

    const patterns = new Set<string>();
    for (const frame of frames) {
      if (frame.frameId === 0) continue;
      if (!frame.url || !frame.url.startsWith('http')) continue;
      try {
        const frameOrigin = new URL(frame.url).origin;
        if (frameOrigin !== topOrigin) {
          const pattern = sitePatternForUrl(frame.url);
          if (pattern) patterns.add(pattern);
        }
      } catch { void 0; }
    }
    return [...patterns];
  } catch {
    return [];
  }
}

export async function grantSiteAccess(
  tab: { id?: number; url?: string },
  playerPatterns?: string[],
): Promise<SiteAccessGrantOutcome> {
  if (tab.id === undefined) return 'denied';

  const mainPattern = sitePatternForUrl(tab.url);
  if (!mainPattern) return 'denied';

  const allPatterns = [mainPattern];
  const collected = playerPatterns ?? await getPlayerFrameOrigins(tab.id);
  for (const pattern of collected) {
    if (!allPatterns.includes(pattern)) allPatterns.push(pattern);
  }

  const granted = await chrome.permissions.request({ origins: allPatterns });
  if (!granted) return 'denied';

  await synchronizeSiteAccess();
  return await injectSiteScripts(tab.id) ? 'injected' : 'reload-required';
}

export async function revokeSiteAccess(input: string | undefined): Promise<boolean> {
  const status = await describeSiteAccess(input);
  if (!status || status.access === 'none') return false;
  const changed = status.access === 'own'
    ? await removeSiteAccess(input)
    : await removeSiteAccessPatterns(status.covering);
  if (!changed) return false;
  await synchronizeSiteAccess();
  return true;
}

export async function revokeSiteAccessPatterns(patterns: string[]): Promise<boolean> {
  const changed = await removeSiteAccessPatterns(patterns);
  if (changed) await synchronizeSiteAccess();
  return changed;
}

const siteAccessRegistration = new SiteAccessRegistration(getGrantedSitePatterns);

export function synchronizeRegisteredContentScripts(): Promise<void> {
  return siteAccessRegistration.synchronize();
}

export function injectSiteScripts(tabId: number): Promise<boolean> {
  return siteAccessRegistration.inject(tabId);
}
