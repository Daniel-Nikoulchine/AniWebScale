import { afterEach, describe, expect, it, vi } from 'vitest';
import { activateGrantedTabs } from '../src/background/site-access-activation';

function installChrome(blockedTabs: number[] = []) {
  const badges = new Map<number, string>();
  const query = vi.fn(async () => [{ id: 1 }, { id: 2 }, {}]);
  const executeScript = vi.fn(async ({ target }: { target: { tabId: number } }) => {
    if (blockedTabs.includes(target.tabId)) throw new Error('Cannot access contents');
    return [];
  });
  vi.stubGlobal('chrome', {
    tabs: { query },
    scripting: { executeScript },
    webNavigation: { getAllFrames: async () => [{ frameId: 0, url: 'https://video.example/watch' }] },
    i18n: { getMessage: (key: string) => key },
    action: {
      setBadgeText: async ({ tabId, text }: { tabId: number; text: string }) => { badges.set(tabId, text); },
      setBadgeBackgroundColor: async () => undefined,
      setTitle: async () => undefined,
    },
  });
  return { badges, query, executeScript };
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('activating open tabs after a site was allowed', () => {
  it('starts the scripts in every matching tab without a reload badge', async () => {
    const { badges, query, executeScript } = installChrome();
    await activateGrantedTabs(['https://video.example/*']);
    expect(query).toHaveBeenCalledWith({ url: ['https://video.example/*'], discarded: false });
    expect(new Set(executeScript.mock.calls.map(([injection]) => injection.target.tabId))).toEqual(new Set([1, 2]));
    expect([...badges]).toEqual(expect.arrayContaining([[1, ''], [2, '']]));
  });

  it('marks only the tab that still needs a reload', async () => {
    const { badges } = installChrome([2]);
    await activateGrantedTabs(['https://video.example/*']);
    expect(badges.get(1)).toBe('');
    expect(badges.get(2)).toBe('!');
  });

  it('does nothing for grants without website origins', async () => {
    const { query } = installChrome();
    await activateGrantedTabs([]);
    expect(query).not.toHaveBeenCalled();
  });
});
