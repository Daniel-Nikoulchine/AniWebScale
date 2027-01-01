import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const SESSION = { sessionId: 'session-1', tabId: 7, frameId: 0, videoId: 'video-1' };

const mocks = vi.hoisted(() => {
  const inSession = (sender: any) => sender?.tab?.id === 7 && (sender?.frameId ?? 0) === 0;
  const defaults = {
    claim: async () => ({ ok: true }),
    release: async () => undefined,
    startFallback: async () => ({ ok: true, sessionId: 'session-1' }),
    stop: async (_message: any, sender: any) => (inSession(sender)
      ? { ok: true }
      : { ok: false, message: 'The native stop request did not belong to the active session.' }),
    updateConfiguration: async () => undefined,
    playbackState: async (_message: any, sender: any) => (inSession(sender)
      ? { ok: true }
      : { ok: false, message: 'Invalid native playback state.' }),
    refresh: async () => false,
    disable: async () => undefined,
    loadActive: async () => ({ tabId: 7 }) as { tabId: number } | null,
  };
  const session = {
    claimEnhancement: vi.fn(defaults.claim),
    releaseEnhancement: vi.fn(defaults.release),
    startNativeFallback: vi.fn(defaults.startFallback),
    stopFromControlMessage: vi.fn(defaults.stop),
    updateConfigurationFromControlMessage: vi.fn(defaults.updateConfiguration),
    playbackStateFromControlMessage: vi.fn(defaults.playbackState),
    refreshStoredConfiguration: vi.fn(defaults.refresh),
    disableForSettings: vi.fn(defaults.disable),
    recoverPersistedSession: vi.fn(async () => undefined),
    handleTabNavigated: vi.fn(async () => undefined),
    handleTabRemoved: vi.fn(async () => undefined),
    handleWindowRemoved: vi.fn(async () => undefined),
    store: { loadActiveEnhancement: vi.fn(defaults.loadActive) },
  };
  const frameAccess = { handle: vi.fn(async () => ({ ok: true, outcome: 'injected' as const })) };
  const resetConsent = vi.fn(async () => undefined);
  const state = {
    extensionEnabled: true,
    tabs: [] as Array<{ id: number }>,
    tabReply: undefined as unknown,
    serialized: undefined as unknown,
  };
  function resetFakes() {
    session.claimEnhancement.mockReset().mockImplementation(defaults.claim);
    session.releaseEnhancement.mockReset().mockImplementation(defaults.release);
    session.startNativeFallback.mockReset().mockImplementation(defaults.startFallback);
    session.stopFromControlMessage.mockReset().mockImplementation(defaults.stop);
    session.updateConfigurationFromControlMessage.mockReset().mockImplementation(defaults.updateConfiguration);
    session.playbackStateFromControlMessage.mockReset().mockImplementation(defaults.playbackState);
    session.refreshStoredConfiguration.mockReset().mockImplementation(defaults.refresh);
    session.disableForSettings.mockReset().mockImplementation(defaults.disable);
    session.store.loadActiveEnhancement.mockReset().mockImplementation(defaults.loadActive);
    frameAccess.handle.mockReset().mockImplementation(async () => ({ ok: true, outcome: 'injected' as const }));
    resetConsent.mockReset().mockImplementation(async () => undefined);
    state.extensionEnabled = true;
    state.tabs = [];
    state.tabReply = undefined;
  }
  return { session, frameAccess, resetConsent, state, resetFakes };
});

vi.mock('../src/background/native-session', () => ({
  NativeSession: class {
    constructor(deps: { serialized: unknown }) {
      mocks.state.serialized = deps.serialized;
      return mocks.session;
    }
  },
}));
vi.mock('../src/shared/native-consent', () => ({
  requestNativeConsent: vi.fn(async () => true),
  resetNativeConsent: mocks.resetConsent,
}));
vi.mock('../src/site-access', () => ({
  synchronizeRegisteredContentScripts: vi.fn(async () => {}),
  injectSiteScripts: vi.fn(async () => true),
  createIframeSiteAccessManager: () => ({ handle: mocks.frameAccess.handle }),
}));

function installChrome() {
  vi.stubGlobal('chrome', {
    runtime: {
      id: 'test-extension-id',
      onMessage: { addListener: vi.fn() },
      onStartup: { addListener: vi.fn() },
      onInstalled: { addListener: vi.fn() },
      getURL: (path: string) => `chrome-extension://test-extension-id/${path}`,
      lastError: undefined,
    },
    webNavigation: {
      getAllFrames: vi.fn(async () => [
        { frameId: 0, url: 'https://a.example/watch' },
        { frameId: 1, url: 'https://voe.sx/embed/abc' },
      ]),
    },
    tabs: {
      onUpdated: { addListener: vi.fn() },
      onRemoved: { addListener: vi.fn() },
      query: vi.fn(async () => mocks.state.tabs),
      sendMessage: vi.fn(async () => mocks.state.tabReply),
      create: vi.fn(async () => undefined),
    },
    windows: {
      onRemoved: { addListener: vi.fn() },
      create: vi.fn(async () => undefined),
    },
    permissions: {
      onAdded: { addListener: vi.fn() },
      onRemoved: { addListener: vi.fn() },
      contains: vi.fn(async () => true),
      request: vi.fn(async () => true),
    },
    storage: {
      local: {
        get: vi.fn(async (keys: string | string[]) => {
          const list = Array.isArray(keys) ? keys : [keys];
          const out: Record<string, unknown> = {};
          if (list.includes('extensionEnabled')) out.extensionEnabled = mocks.state.extensionEnabled;
          return out;
        }),
        set: vi.fn(async () => undefined),
        remove: vi.fn(async () => undefined),
      },
      sync: {
        get: vi.fn(async () => ({})),
        set: vi.fn(async () => undefined),
        remove: vi.fn(async () => undefined),
      },
      onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
    },
  });
}

let handleBackgroundMessage: typeof import('../src/background').handleBackgroundMessage;

let runSerialized: <T>(operation: () => Promise<T>) => Promise<T>;
let finishRecovery = (): void => undefined;

beforeAll(async () => {
  installChrome();
  mocks.session.recoverPersistedSession.mockImplementationOnce(
    () => new Promise<undefined>(resolve => { finishRecovery = () => resolve(undefined); }),
  );
  ({ handleBackgroundMessage } = await import('../src/background'));
  runSerialized = mocks.state.serialized as typeof runSerialized;
});

beforeEach(() => {
  mocks.resetFakes();
});

const senderFrom = (): chrome.runtime.MessageSender => ({
  id: 'test-extension-id',
  url: 'chrome-extension://test-extension-id/options.html',
  origin: 'https://a.example',
  tab: { id: SESSION.tabId },
  frameId: SESSION.frameId,
} as unknown as chrome.runtime.MessageSender);

describe('startup recovery', () => {
  it('blocks serialized session work until recovery finishes', async () => {
    const operation = vi.fn(async () => undefined);
    const queued = runSerialized(operation);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(operation).not.toHaveBeenCalled();
    finishRecovery();
    await queued;
    expect(operation).toHaveBeenCalledOnce();
  });
});

describe('background message handler', () => {
  it('returns undefined for unknown message types', async () => {
    await expect(handleBackgroundMessage({ type: 'SOMETHING_ELSE' }, {} as chrome.runtime.MessageSender))
      .resolves.toBeUndefined();
    await expect(handleBackgroundMessage({ type: 'NATIVE_STATUS' }, {} as chrome.runtime.MessageSender))
      .resolves.toBeUndefined();
  });

  it('answers malformed payloads with the exact rejection envelope', async () => {
    await expect(handleBackgroundMessage({ type: 'ENHANCEMENT_CLAIM' }, {} as chrome.runtime.MessageSender))
      .resolves.toEqual({ ok: false, message: 'Missing video ID.' });
    await expect(handleBackgroundMessage({ type: 'NATIVE_FALLBACK_REQUEST' }, {} as chrome.runtime.MessageSender))
      .resolves.toEqual({ ok: false, status: 'denied', message: 'The native fallback request was invalid.' });
  });

  it('claims the enhancement through the native session', async () => {
    const sender = senderFrom();
    await expect(handleBackgroundMessage({ type: 'ENHANCEMENT_CLAIM', videoId: 'video-1' }, sender))
      .resolves.toEqual({ ok: true });
    expect(mocks.session.claimEnhancement).toHaveBeenCalledWith('video-1', sender);
  });

  it('denies native fallback while the extension is disabled', async () => {
    mocks.state.extensionEnabled = false;
    await expect(handleBackgroundMessage({
      type: 'NATIVE_FALLBACK_REQUEST',
      videoId: 'video-1',
      configuration: { mode: 'A', quality: 'M' },
      videoRect: { x: 0, y: 0, width: 320, height: 180, devicePixelRatio: 1 },
    }, senderFrom())).resolves.toEqual({
      ok: false,
      status: 'denied',
      message: 'AniWebScale is disabled.',
    });
    expect(mocks.session.startNativeFallback).not.toHaveBeenCalled();
  });

  it('rejects control messages from senders outside the active session', async () => {
    const outsider = { tab: { id: 99 }, frameId: 3 } as unknown as chrome.runtime.MessageSender;

    await expect(handleBackgroundMessage({
      type: 'NATIVE_STOP',
      sessionId: SESSION.sessionId,
      videoId: SESSION.videoId,
    }, outsider)).resolves.toEqual({
      ok: false,
      message: 'The native stop request did not belong to the active session.',
    });
  });

  it('denies a configuration update while the extension is disabled', async () => {
    mocks.state.extensionEnabled = false;
    await expect(handleBackgroundMessage({
      type: 'NATIVE_UPDATE_CONFIGURATION',
      videoId: SESSION.videoId,
      configuration: { mode: 'A', quality: 'M' },
    }, senderFrom())).resolves.toEqual({ ok: false, message: 'AniWebScale is disabled.' });
    expect(mocks.session.updateConfigurationFromControlMessage).not.toHaveBeenCalled();
  });

  it('delegates playback state to the native session operation', async () => {
    const outsider = { tab: { id: 99 }, frameId: 4 } as unknown as chrome.runtime.MessageSender;

    await expect(handleBackgroundMessage({
      type: 'NATIVE_PLAYBACK_STATE',
      sessionId: SESSION.sessionId,
      videoId: SESSION.videoId,
      playbackActive: true,
      mediaTime: 1,
    }, outsider)).resolves.toEqual({ ok: false, message: 'Invalid native playback state.' });
    expect(mocks.session.playbackStateFromControlMessage).toHaveBeenCalledTimes(1);

    await expect(handleBackgroundMessage({
      type: 'NATIVE_PLAYBACK_STATE',
      sessionId: SESSION.sessionId,
      videoId: SESSION.videoId,
      playbackActive: true,
      mediaTime: 1,
    }, senderFrom())).resolves.toEqual({ ok: true });
    expect(mocks.session.playbackStateFromControlMessage).toHaveBeenCalledTimes(2);
  });

  it('stops the session and clears the claim when settings arrive while disabled', async () => {
    mocks.state.extensionEnabled = false;

    await expect(handleBackgroundMessage({ type: 'SETTINGS_UPDATED' }, senderFrom())).resolves.toEqual({ ok: true, applied: true });
    expect(mocks.session.disableForSettings).toHaveBeenCalledTimes(1);
    expect(mocks.session.refreshStoredConfiguration).not.toHaveBeenCalled();
  });

  it('pushes the persisted configuration only for an orphaned live session', async () => {
    mocks.session.refreshStoredConfiguration.mockResolvedValue(true);

    await expect(handleBackgroundMessage({ type: 'SETTINGS_UPDATED' }, senderFrom())).resolves.toEqual({ ok: true, applied: true });
    expect(mocks.session.refreshStoredConfiguration).toHaveBeenCalledTimes(1);

    mocks.session.store.loadActiveEnhancement.mockResolvedValue(null);
    await expect(handleBackgroundMessage({ type: 'SETTINGS_UPDATED' }, senderFrom()))
      .resolves.toEqual({ ok: true, applied: false });
    expect(mocks.session.refreshStoredConfiguration).toHaveBeenCalledTimes(1);
  });

  it('reports applied when a tab confirms the settings apply', async () => {
    mocks.state.tabs = [{ id: 1 }];
    mocks.state.tabReply = { applied: true };
    mocks.session.store.loadActiveEnhancement.mockResolvedValue(null);
    await expect(handleBackgroundMessage({ type: 'SETTINGS_UPDATED' }, senderFrom()))
      .resolves.toEqual({ ok: true, applied: true });
  });

  it('skips render broadcasts for non-render setting changes', async () => {
    mocks.state.tabs = [{ id: 1 }];
    const sendMessage = vi.mocked(chrome.tabs.sendMessage);
    sendMessage.mockClear();
    await expect(handleBackgroundMessage({
      type: 'SETTINGS_UPDATED', keys: ['theme', 'uiLanguage'],
    }, senderFrom())).resolves.toEqual({ ok: true, applied: true });
    expect(sendMessage).not.toHaveBeenCalled();
    expect(mocks.session.refreshStoredConfiguration).not.toHaveBeenCalled();
  });

  it('resets one consent origin or all of them', async () => {
    await handleBackgroundMessage({ type: 'NATIVE_RESET_CONSENT', origin: 'https://a.example' }, senderFrom());
    expect(mocks.resetConsent).toHaveBeenCalledWith('https://a.example');
    await handleBackgroundMessage({ type: 'NATIVE_RESET_CONSENT' }, senderFrom());
    expect(mocks.resetConsent).toHaveBeenCalledWith(undefined);
  });

  it('rejects an invalid consent origin without clearing all consents', async () => {
    await expect(handleBackgroundMessage({
      type: 'NATIVE_RESET_CONSENT',
      origin: 'javascript:alert(1)',
    }, senderFrom())).resolves.toEqual({ ok: false, message: 'Invalid consent origin.' });
    expect(mocks.resetConsent).not.toHaveBeenCalled();
  });

  it('answers site-access sync', async () => {
    await expect(handleBackgroundMessage({ type: 'SITE_ACCESS_SYNC' }, senderFrom()))
      .resolves.toEqual({ ok: true });
  });

  it('routes fullscreen player access requests to the manager', async () => {
    const sender = senderFrom();
    await expect(handleBackgroundMessage({
      type: 'SITE_ACCESS_IFRAME_REQUEST',
      origin: 'https://voe.sx',
    }, sender)).resolves.toEqual({ ok: true, outcome: 'injected' });
    expect(mocks.frameAccess.handle).toHaveBeenCalledWith('https://voe.sx', SESSION.tabId);
  });

  it('rejects player access requests with a non-http origin', async () => {
    await expect(handleBackgroundMessage({
      type: 'SITE_ACCESS_IFRAME_REQUEST',
      origin: 'chrome://settings',
    }, senderFrom())).resolves.toEqual({ ok: false, message: 'Invalid player origin.' });
    expect(mocks.frameAccess.handle).not.toHaveBeenCalled();
  });

  it('denies extension-page-only messages from a content-script sender', async () => {
    const contentSender = {
      id: 'test-extension-id',
      url: 'https://a.example/watch',
      origin: 'https://a.example',
      tab: { id: SESSION.tabId },
      frameId: 0,
    } as unknown as chrome.runtime.MessageSender;

    await expect(handleBackgroundMessage({ type: 'SETTINGS_UPDATED' }, contentSender))
      .resolves.toMatchObject({ ok: false, applied: false });
    await expect(handleBackgroundMessage({ type: 'NATIVE_RESET_CONSENT', origin: 'https://a.example' }, contentSender))
      .resolves.toMatchObject({ ok: false });
    await expect(handleBackgroundMessage({ type: 'SITE_ACCESS_SYNC' }, contentSender))
      .resolves.toMatchObject({ ok: false });
    expect(mocks.resetConsent).not.toHaveBeenCalled();
    expect(mocks.session.disableForSettings).not.toHaveBeenCalled();
  });

  it('denies player access requests for origins that are not frames of the tab', async () => {
    await expect(handleBackgroundMessage({
      type: 'SITE_ACCESS_IFRAME_REQUEST',
      origin: 'https://not-a-frame.example',
    }, senderFrom())).resolves.toEqual({
      ok: false,
      message: 'Player origin is not a frame of this tab.',
    });
    expect(mocks.frameAccess.handle).not.toHaveBeenCalled();
  });

  it('denies HTTP endpoint info without a granted content-script sender', async () => {
    const outsider = { tab: { id: 99 }, frameId: 0 } as unknown as chrome.runtime.MessageSender;
    await expect(handleBackgroundMessage({ type: 'REALESRGAN_HTTP_INFO' }, outsider))
      .resolves.toMatchObject({ ok: false });
  });
});
