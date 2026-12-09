import { parseStatusResponse, siteAccessResultMessage, siteAccessSyncMessage, type ResponseEnvelope } from './shared/runtime-messages';
import { parseHttpOrigin } from './shared/runtime-messages';
import { SiteAccessRegistration } from './site-access-registration';
import { log } from './utils/logger';

function isHttpMatchPattern(pattern: string): boolean {
  return /^https?:\/\/[^/]+\/\*$/.test(pattern);
}

export function sitePatternForUrl(input: string | undefined): string | null {
  const origin = parseHttpOrigin(input);
  if (!origin) return null;
  const url = new URL(origin);
  return `${url.protocol}//${url.hostname}/*`;
}

function isBroadSitePattern(pattern: string): boolean {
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

async function removeSiteAccessPatterns(patterns: string[]): Promise<boolean> {
  const origins = [...new Set(patterns.filter(isHttpMatchPattern))];
  return origins.length > 0 ? chrome.permissions.remove({ origins }) : false;
}


type SiteAccessClassification = 'own' | 'broad' | 'none';

interface SiteAccessStatus {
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
  const response: unknown = await chrome.runtime.sendMessage(siteAccessSyncMessage());
  const status = parseStatusResponse(response);
  if (!status.ok) throw new Error(status.message || 'Site access could not be applied.');
}

type SiteAccessGrantOutcome = 'injected' | 'reload-required' | 'denied';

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

type FrameAccessOutcome = 'injected' | 'prompting' | 'suppressed';

type FrameAccessResultOutcome = 'granted' | 'denied' | 'failed';

export interface FrameAccessReply extends ResponseEnvelope {
  outcome?: FrameAccessOutcome;
}

export interface IframeSiteAccessDeps {
  contains(patterns: string[]): Promise<boolean>;
  request(patterns: string[]): Promise<boolean>;
  synchronize(): Promise<void>;
  inject(tabId: number): Promise<boolean>;
  notify(tabId: number, origin: string, outcome: FrameAccessResultOutcome, applied?: boolean): void;
  openGrantPage(origin: string, tabId?: number): void;
  now(): number;
}

export class IframeSiteAccessManager {
  private readonly lastPrompted = new Map<string, number>();
  private readonly pending = new Map<string, { at: number; token: symbol }>();

  constructor(
    private readonly deps: IframeSiteAccessDeps,
    private readonly cooldownMs = 10_000,
    private readonly stalePendingMs = 45_000,
  ) {}

  async handle(origin: string, tabId?: number): Promise<FrameAccessReply> {
    const pattern = sitePatternForUrl(origin);
    if (!pattern) return { ok: false, message: 'Unsupported player origin.' };

    if (await this.deps.contains([pattern])) {
      if (tabId !== undefined) {
        try {
          await this.deps.inject(tabId);
        } catch (error) { log.debug('[SiteAccess] Player-frame injection during access check failed', error); }
      }
      return { ok: true, outcome: 'injected' };
    }

    const now = this.deps.now();
    const pending = this.pending.get(pattern);
    if (pending !== undefined) {
      if (now - pending.at < this.stalePendingMs) {
        return { ok: true, outcome: 'suppressed' };
      }
      this.pending.delete(pattern);
    }
    const lastPrompted = this.lastPrompted.get(pattern);
    if (lastPrompted !== undefined && now - lastPrompted < this.cooldownMs) {
      return { ok: true, outcome: 'suppressed' };
    }

    this.lastPrompted.set(pattern, now);
    const pendingToken = Symbol('player-access-prompt');
    this.pending.set(pattern, { at: now, token: pendingToken });
    this.schedule(pattern, origin, tabId, pendingToken);
    return { ok: true, outcome: 'prompting' };
  }

  private schedule(pattern: string, origin: string, tabId: number | undefined, pendingToken: symbol): void {
    void this.complete(pattern, origin, tabId, pendingToken)
      .catch(error => {
        log.error('[AniWebScale] Player access request failed.', error);
      });
  }

  private async complete(
    pattern: string,
    origin: string,
    tabId: number | undefined,
    pendingToken: symbol,
  ): Promise<void> {
    let granted: boolean;
    try {
      granted = await this.deps.request([pattern]);
    } catch {
      this.clearPending(pattern, pendingToken);
      if (tabId !== undefined) this.deps.notify(tabId, origin, 'failed');
      this.deps.openGrantPage(origin, tabId);
      return;
    }
    this.clearPending(pattern, pendingToken);

    if (!granted) {
      if (tabId !== undefined) this.deps.notify(tabId, origin, 'denied');
      return;
    }

    try {
      await this.deps.synchronize();
    } catch (error) {
      log.error('[AniWebScale] Could not register scripts for the granted player origin.', error);
    }
    if (tabId !== undefined) {
      let applied = false;
      try {
        applied = await this.deps.inject(tabId);
      } catch (error) {
        log.error('[AniWebScale] Could not inject scripts into the player frame.', error);
      }
      this.deps.notify(tabId, origin, 'granted', applied);
    }
  }

  private clearPending(pattern: string, pendingToken: symbol): void {
    if (this.pending.get(pattern)?.token === pendingToken) this.pending.delete(pattern);
  }
}

export function createIframeSiteAccessManager(
  synchronize: () => Promise<void> = synchronizeRegisteredContentScripts,
): IframeSiteAccessManager {
  return new IframeSiteAccessManager({
    contains: patterns => chrome.permissions.contains({ origins: patterns }),
    request: patterns => chrome.permissions.request({ origins: patterns }),
    synchronize,
    inject: injectSiteScripts,
    notify: (tabId, origin, outcome, applied) => {
      void chrome.tabs.sendMessage(
        tabId,
        siteAccessResultMessage({ origin, outcome, ...(applied !== undefined ? { applied } : {}) }),
        { frameId: 0 },
      ).catch(error => { log.debug('[SiteAccess] Player access notify failed', error); });
    },
    openGrantPage: (origin, tabId) => {
      setTimeout(() => {
        const query = new URLSearchParams({ origin });
        if (tabId !== undefined) query.set('tabId', String(tabId));
        void chrome.windows.create({
          url: chrome.runtime.getURL(`grant.html?${query.toString()}`),
          type: 'popup',
          width: 500,
          height: 480,
        });
      }, 200);
    },
    now: () => Date.now(),
  });
}
