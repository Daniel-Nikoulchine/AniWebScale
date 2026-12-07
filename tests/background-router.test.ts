import { describe, expect, it, vi } from 'vitest';
import { createBackgroundRouter, type BackgroundRouterDependencies } from '../src/background/router';
import type { NativeSessionIdentity } from '../src/shared/native-session-messages';
import type { RealEsrganHttpEndpoint } from '../src/background/realesrgan-http-info';

const SESSION: NativeSessionIdentity = {
  sessionId: 'session-1',
  tabId: 7,
  frameId: 0,
  videoId: 'video-1',
};

function installDeps(overrides: {
  enhancement?: Partial<BackgroundRouterDependencies['enhancement']>;
  native?: Partial<BackgroundRouterDependencies['native']>;
  platform?: Partial<BackgroundRouterDependencies['platform']>;
} = {}) {
  const deps: BackgroundRouterDependencies = {
    enhancement: {
      claim: vi.fn(async () => ({ ok: true })),
      release: vi.fn(async () => undefined),
      loadActive: vi.fn(async () => ({ tabId: 7 })),
      ...overrides.enhancement,
    },
    native: {
      startFallback: vi.fn(async () => ({ ok: true, sessionId: 'session-1' })),
      stopFromControlMessage: vi.fn(async (_message, sender) => (sender.tab?.id === SESSION.tabId
        && (sender.frameId ?? 0) === SESSION.frameId
        ? { ok: true }
        : { ok: false, message: 'The native stop request did not belong to the active session.' })),
      updateConfigurationFromControlMessage: vi.fn(async () => undefined),
      playbackStateFromControlMessage: vi.fn(async (_message, sender) => (sender.tab?.id === SESSION.tabId
        && (sender.frameId ?? 0) === SESSION.frameId
        ? { ok: true }
        : { ok: false, message: 'Invalid native playback state.' })),
      refreshStoredConfiguration: vi.fn(async () => false),
      disableForSettings: vi.fn(async () => undefined),
      ...overrides.native,
    },
    platform: {
      serialized: vi.fn(task => task()),
      isExtensionEnabled: vi.fn(async () => true),
      broadcastSettingsUpdated: vi.fn(async () => false),
      updateSiteAccess: vi.fn(async () => undefined),
      requestFrameSiteAccess: vi.fn(async () => ({ ok: true, outcome: 'injected' as const })),
      resetConsent: vi.fn(async () => undefined),
      realEsrganHttpInfo: vi.fn(async (): Promise<RealEsrganHttpEndpoint> => ({ ok: false, message: 'not wired in tests' })),
      ...overrides.platform,
    },
  };
  return { deps, handleMessage: createBackgroundRouter(deps) };
}

const senderFrom = (session = SESSION): chrome.runtime.MessageSender => ({
  tab: { id: session.tabId },
  frameId: session.frameId,
} as unknown as chrome.runtime.MessageSender);

describe('background router', () => {
  it('returns undefined for unknown message types', async () => {
    const { handleMessage } = installDeps();
    await expect(handleMessage({ type: 'SOMETHING_ELSE' }, {} as chrome.runtime.MessageSender))
      .resolves.toBeUndefined();
    await expect(handleMessage({ type: 'NATIVE_STATUS' }, {} as chrome.runtime.MessageSender))
      .resolves.toBeUndefined();
  });

  it('answers malformed payloads with the exact rejection envelope', async () => {
    const { handleMessage } = installDeps();
    await expect(handleMessage({ type: 'ENHANCEMENT_CLAIM' }, {} as chrome.runtime.MessageSender))
      .resolves.toEqual({ ok: false, message: 'Missing video ID.' });
    await expect(handleMessage({ type: 'NATIVE_FALLBACK_REQUEST' }, {} as chrome.runtime.MessageSender))
      .resolves.toEqual({ ok: false, status: 'denied', message: 'The native fallback request was invalid.' });
  });

  it('denies native fallback while the extension is disabled', async () => {
    const { deps, handleMessage } = installDeps({ platform: { isExtensionEnabled: vi.fn(async () => false) } });
    await expect(handleMessage({
      type: 'NATIVE_FALLBACK_REQUEST',
      videoId: 'video-1',
      configuration: { mode: 'A', quality: 'M', frameGenerationEnabled: false },
      videoRect: { x: 0, y: 0, width: 320, height: 180, devicePixelRatio: 1 },
    }, senderFrom())).resolves.toEqual({
      ok: false,
      status: 'denied',
      message: 'AniWebScale is disabled.',
    });
    expect(deps.native.startFallback).not.toHaveBeenCalled();
  });

  it('rejects control messages from senders outside the active session', async () => {
    const { handleMessage } = installDeps();
    const outsider = { tab: { id: 99 }, frameId: 3 } as unknown as chrome.runtime.MessageSender;

    await expect(handleMessage({
      type: 'NATIVE_STOP',
      sessionId: SESSION.sessionId,
      videoId: SESSION.videoId,
    }, outsider)).resolves.toEqual({
      ok: false,
      message: 'The native stop request did not belong to the active session.',
    });
  });

  it('denies a configuration update while the extension is disabled', async () => {
    const { deps, handleMessage } = installDeps({ platform: { isExtensionEnabled: vi.fn(async () => false) } });
    await expect(handleMessage({
      type: 'NATIVE_UPDATE_CONFIGURATION',
      videoId: SESSION.videoId,
      configuration: { mode: 'A', quality: 'M', frameGenerationEnabled: false },
    }, senderFrom())).resolves.toEqual({ ok: false, message: 'AniWebScale is disabled.' });
    expect(deps.native.updateConfigurationFromControlMessage).not.toHaveBeenCalled();
  });

  it('delegates playback state to the native session operation', async () => {
    const { deps, handleMessage } = installDeps();
    const outsider = { tab: { id: 99 }, frameId: 4 } as unknown as chrome.runtime.MessageSender;

    await expect(handleMessage({
      type: 'NATIVE_PLAYBACK_STATE',
      sessionId: SESSION.sessionId,
      videoId: SESSION.videoId,
      playbackActive: true,
      mediaTime: 1,
    }, outsider)).resolves.toEqual({ ok: false, message: 'Invalid native playback state.' });
    expect(deps.native.playbackStateFromControlMessage).toHaveBeenCalledTimes(1);

    await expect(handleMessage({
      type: 'NATIVE_PLAYBACK_STATE',
      sessionId: SESSION.sessionId,
      videoId: SESSION.videoId,
      playbackActive: true,
      mediaTime: 1,
    }, senderFrom())).resolves.toEqual({ ok: true });
    expect(deps.native.playbackStateFromControlMessage).toHaveBeenCalledTimes(2);
  });

  it('stops the session and clears the claim when settings arrive while disabled', async () => {
    const { deps, handleMessage } = installDeps({ platform: { isExtensionEnabled: vi.fn(async () => false) } });

    await expect(handleMessage({ type: 'SETTINGS_UPDATED' }, senderFrom())).resolves.toEqual({ ok: true, applied: true });
    expect(deps.native.disableForSettings).toHaveBeenCalledTimes(1);
    expect(deps.native.refreshStoredConfiguration).not.toHaveBeenCalled();
  });

  it('pushes the persisted configuration only for an orphaned live session', async () => {
    const { deps, handleMessage } = installDeps({
      native: { refreshStoredConfiguration: vi.fn(async () => true) },
    });

    await expect(handleMessage({ type: 'SETTINGS_UPDATED' }, senderFrom())).resolves.toEqual({ ok: true, applied: true });
    expect(deps.native.refreshStoredConfiguration).toHaveBeenCalledTimes(1);

    const idle = installDeps({
      enhancement: { loadActive: vi.fn(async () => null) },
    });
    await expect(idle.handleMessage({ type: 'SETTINGS_UPDATED' }, senderFrom()))
      .resolves.toEqual({ ok: true, applied: false });
    expect(idle.deps.native.refreshStoredConfiguration).not.toHaveBeenCalled();
  });

  it('reports applied when a tab confirms the settings apply', async () => {
    const { handleMessage } = installDeps({
      platform: { broadcastSettingsUpdated: vi.fn(async () => true) },
      enhancement: { loadActive: vi.fn(async () => null) },
    });
    await expect(handleMessage({ type: 'SETTINGS_UPDATED' }, senderFrom()))
      .resolves.toEqual({ ok: true, applied: true });
  });

  it('resets one consent origin or all of them', async () => {
    const { deps, handleMessage } = installDeps();
    await handleMessage({ type: 'NATIVE_RESET_CONSENT', origin: 'https://a.example' }, senderFrom());
    expect(deps.platform.resetConsent).toHaveBeenCalledWith('https://a.example');
    await handleMessage({ type: 'NATIVE_RESET_CONSENT' }, senderFrom());
    expect(deps.platform.resetConsent).toHaveBeenCalledWith(undefined);
  });

  it('rejects an invalid consent origin without clearing all consents', async () => {
    const { deps, handleMessage } = installDeps();
    await expect(handleMessage({
      type: 'NATIVE_RESET_CONSENT',
      origin: 'javascript:alert(1)',
    }, senderFrom())).resolves.toEqual({ ok: false, message: 'Invalid consent origin.' });
    expect(deps.platform.resetConsent).not.toHaveBeenCalled();
  });

  it('routes site-access sync to its dep', async () => {
    const { deps, handleMessage } = installDeps();
    await handleMessage({ type: 'SITE_ACCESS_SYNC' }, senderFrom());
    expect(deps.platform.updateSiteAccess).toHaveBeenCalledTimes(1);
  });

  it('routes fullscreen player access requests to the manager', async () => {
    const { deps, handleMessage } = installDeps();
    const sender = senderFrom();
    await expect(handleMessage({
      type: 'SITE_ACCESS_IFRAME_REQUEST',
      origin: 'https://voe.sx',
    }, sender)).resolves.toEqual({ ok: true, outcome: 'injected' });
    expect(deps.platform.requestFrameSiteAccess).toHaveBeenCalledWith('https://voe.sx', sender);
  });

  it('rejects player access requests with a non-http origin', async () => {
    const { deps, handleMessage } = installDeps();
    await expect(handleMessage({
      type: 'SITE_ACCESS_IFRAME_REQUEST',
      origin: 'chrome://settings',
    }, senderFrom())).resolves.toEqual({ ok: false, message: 'Invalid player origin.' });
    expect(deps.platform.requestFrameSiteAccess).not.toHaveBeenCalled();
  });
});
