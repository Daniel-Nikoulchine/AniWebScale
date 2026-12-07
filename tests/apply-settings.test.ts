import { afterEach, describe, expect, it, vi } from 'vitest';
import { applySettings, applySiteProfileToggle } from '../src/utils/apply-settings';
import { createSiteProfileWriter } from '../src/utils/site-settings';
import { parseRuntimeRequest } from '../src/shared/runtime-messages';
import { DEFAULT_SETTINGS } from '../src/utils/settings';

function installChromeMock(sendResponse: unknown = { ok: true }) {
  const callbacks: Array<() => void> = [];
  const set = vi.fn((_values: Record<string, unknown>, callback: () => void) => {
    callbacks.push(callback);
  });
  const sendMessage = vi.fn(async () => sendResponse);
  vi.stubGlobal('chrome', {
    runtime: { lastError: null, sendMessage },
    storage: { local: { set, remove: vi.fn() } },
  });
  return { callbacks, set };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('settings application', () => {
  it('serializes overlapping saves in invocation order', async () => {
    const { callbacks, set } = installChromeMock();

    const first = applySettings({ mode: 'A' });
    await vi.waitFor(() => expect(set).toHaveBeenCalledTimes(1));

    const second = applySettings({ mode: 'B' });
    await Promise.resolve();
    expect(set).toHaveBeenCalledTimes(1);

    callbacks[0]();
    await vi.waitFor(() => expect(set).toHaveBeenCalledTimes(2));
    callbacks[1]();

    await expect(first).resolves.toBe('applied');
    await expect(second).resolves.toBe('applied');
    expect(set.mock.calls[0][0]).toMatchObject({ mode: 'A' });
    expect(set.mock.calls[1][0]).toMatchObject({ mode: 'B' });
  });

  it('persists local-only options before notifying the background', async () => {
    const { callbacks, set } = installChromeMock();

    const result = applySettings({ mode: 'A' }, { local: { verboseLogging: true } });
    await vi.waitFor(() => expect(set).toHaveBeenCalledTimes(1));
    callbacks[0]();
    await vi.waitFor(() => expect(set).toHaveBeenCalledTimes(2));
    callbacks[1]();

    await expect(result).resolves.toBe('applied');
    expect(set.mock.calls[0][0]).toMatchObject({ mode: 'A' });
    expect(set.mock.calls[1][0]).toEqual({ verboseLogging: true });
  });

  it('reports saved-not-applied when the background refuses the update', async () => {
    const { callbacks } = installChromeMock({ ok: false });

    const result = applySettings({ mode: 'B' });
    await vi.waitFor(() => expect(callbacks).toHaveLength(1));
    callbacks[0]();

    await expect(result).resolves.toBe('saved-not-applied');
  });

  it('reports saved-not-applied when the background cannot be reached', async () => {
    const callbacks: Array<() => void> = [];
    const set = vi.fn((_values: Record<string, unknown>, callback: () => void) => {
      callbacks.push(callback);
    });
    vi.stubGlobal('chrome', {
      runtime: { lastError: null, sendMessage: vi.fn(async () => { throw new Error('no receiver'); }) },
      storage: { local: { set, remove: vi.fn() } },
    });

    const result = applySettings({ mode: 'B' });
    await vi.waitFor(() => expect(callbacks).toHaveLength(1));
    callbacks[0]();

    await expect(result).resolves.toBe('saved-not-applied');
  });

  it('reports failed when persistence itself rejects', async () => {
    const runtimeStub: { lastError: { message: string } | null; sendMessage: ReturnType<typeof vi.fn> } = {
      lastError: null,
      sendMessage: vi.fn(async () => ({ ok: true })),
    };
    const set = vi.fn((_values: Record<string, unknown>, callback: () => void) => {
      runtimeStub.lastError = { message: 'quota exceeded' };
      callback();
    });
    vi.stubGlobal('chrome', {
      runtime: runtimeStub,
      storage: { local: { set, remove: vi.fn() } },
    });

    await expect(applySettings({ mode: 'A' })).resolves.toBe('failed');
  });

  it('persists the full defaults on the options reset path', async () => {
    const { callbacks, set } = installChromeMock();

    const result = applySettings(DEFAULT_SETTINGS, { local: { verboseLogging: false } });
    await vi.waitFor(() => expect(set).toHaveBeenCalledTimes(1));
    callbacks[0]();
    await vi.waitFor(() => expect(set).toHaveBeenCalledTimes(2));
    callbacks[1]();

    await expect(result).resolves.toBe('applied');
    expect(set.mock.calls[0][0]).toEqual(DEFAULT_SETTINGS);
    expect('output' in (set.mock.calls[0][0] as Record<string, unknown>)).toBe(false);
    expect(set.mock.calls[1][0]).toEqual({ verboseLogging: false });
  });
});

describe('website profile toggle', () => {
  const profileKey = 'aniwebscaleSiteProfileV1:https://anime.example';

  function installProfileChromeMock(notifyResponse: () => Promise<unknown>) {
    const storage: Record<string, unknown> = {};
    const writer = createSiteProfileWriter();
    const sendMessage = vi.fn(async (request: unknown) => {
      const parsed = parseRuntimeRequest(request);
      if (parsed.kind === 'message' && parsed.message.type === 'SITE_PROFILE_CHANGE') {
        return writer(parsed.message.change);
      }
      return notifyResponse();
    });
    vi.stubGlobal('chrome', {
      runtime: { lastError: null, sendMessage },
      storage: { local: {
        get: async (keys: string[] | string | null) => keys === null
          ? { ...storage }
          : Object.fromEntries((typeof keys === 'string' ? [keys] : keys).map(key => [key, storage[key]])),
        set: async (values: Record<string, unknown>) => { Object.assign(storage, values); },
        remove: async (keys: string | string[]) => {
          for (const key of typeof keys === 'string' ? [keys] : keys) delete storage[key];
        },
      } },
    });
    return { storage, sendMessage };
  }

  it('enabling persists the submitted image settings as the profile and notifies', async () => {
    const { storage, sendMessage } = installProfileChromeMock(async () => ({ ok: true }));
    const result = await applySiteProfileToggle('https://anime.example/watch/1', true, { mode: 'C', statsEnabled: true });
    expect(result).toBe('applied');
    expect(storage[profileKey]).toMatchObject({ mode: 'C' });
    expect('statsEnabled' in (storage[profileKey] as Record<string, unknown>)).toBe(false);
    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(sendMessage.mock.calls[0][0]).toMatchObject({ type: 'SITE_PROFILE_CHANGE' });
    expect(sendMessage.mock.calls[1][0]).toMatchObject({ type: 'SETTINGS_UPDATED' });
  });

  it('disabling removes the profile and notifies', async () => {
    const { storage, sendMessage } = installProfileChromeMock(async () => ({ ok: true }));
    await applySiteProfileToggle('https://anime.example', true, { mode: 'C' });
    const result = await applySiteProfileToggle('https://anime.example', false, {});
    expect(result).toBe('applied');
    expect(storage[profileKey]).toBeUndefined();
    expect(sendMessage).toHaveBeenCalledTimes(4);
  });

  it('reports saved-not-applied when the background refuses the notify', async () => {
    installProfileChromeMock(async () => ({ ok: false }));
    await expect(applySiteProfileToggle('https://anime.example', true, { mode: 'B' }))
      .resolves.toBe('saved-not-applied');
  });

  it('reports failed when the profile write itself is refused', async () => {
    const sendMessage = vi.fn(async () => ({ ok: false }));
    vi.stubGlobal('chrome', {
      runtime: { lastError: null, sendMessage },
      storage: { local: { get: vi.fn(), set: vi.fn(), remove: vi.fn() } },
    });
    await expect(applySiteProfileToggle('https://anime.example', true, { mode: 'B' }))
      .resolves.toBe('failed');
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });
});
