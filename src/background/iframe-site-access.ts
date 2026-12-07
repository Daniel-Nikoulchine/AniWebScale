import { sitePatternForUrl } from '../site-access';
import type { ResponseEnvelope } from '../shared/runtime-messages';

export type FrameAccessOutcome = 'injected' | 'prompting' | 'suppressed';

export type FrameAccessResultOutcome = 'granted' | 'denied' | 'failed';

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
  private readonly completions = new Set<Promise<void>>();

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
        } catch { void 0; }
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

  async settled(): Promise<void> {
    await Promise.all([...this.completions]);
  }

  private schedule(pattern: string, origin: string, tabId: number | undefined, pendingToken: symbol): void {
    let completion: Promise<void>;
    completion = this.complete(pattern, origin, tabId, pendingToken)
      .catch(error => {
        console.error('[AniWebScale] Player access request failed.', error);
      })
      .finally(() => {
        this.completions.delete(completion);
      });
    this.completions.add(completion);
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
      console.error('[AniWebScale] Could not register scripts for the granted player origin.', error);
    }
    if (tabId !== undefined) {
      let applied = false;
      try {
        applied = await this.deps.inject(tabId);
      } catch (error) {
        console.error('[AniWebScale] Could not inject scripts into the player frame.', error);
      }
      this.deps.notify(tabId, origin, 'granted', applied);
    }
  }

  private clearPending(pattern: string, pendingToken: symbol): void {
    if (this.pending.get(pattern)?.token === pendingToken) this.pending.delete(pattern);
  }
}
