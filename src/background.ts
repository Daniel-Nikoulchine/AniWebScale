import { errorMessage } from './shared/error-message';
import { createAsyncSerializer, fireAndForget } from './shared/async-serializer';
import { parseHttpOrigin, parseRuntimeRequest } from './shared/runtime-messages';
import {
  requestNativeConsent,
  resetNativeConsent,
} from './shared/native-consent';
import { settingsApplyMessage } from './shared/runtime-messages';
import {
  createIframeSiteAccessManager,
  synchronizeRegisteredContentScripts,
  type FrameAccessReply,
} from './site-access';
import { shouldReopenOnboarding } from './shared/onboarding-gating';
import { NativeSession } from './background/native-session';
import { createRealEsrganHttpInfoHandler } from './background/realesrgan-http-info';
import { log } from './utils/logger';

const serialized = createAsyncSerializer();
const serializeSiteAccess = createAsyncSerializer();

function runBackgroundTask(promise: Promise<unknown>, label: string): void {
  fireAndForget(promise, 'Background', label);
}

const nativeSession = new NativeSession({
  sendToFrame,
  requestOriginConsent,
  isExtensionEnabled,
  serialized,
});

function updateSiteAccess(): Promise<void> {
  if (__ANIME4K_E2E__) return Promise.resolve();
  return serializeSiteAccess(async () => {
    await synchronizeRegisteredContentScripts();
  });
}

async function isExtensionEnabled(): Promise<boolean> {
  const stored = await chrome.storage.local.get(['extensionEnabled']);
  return stored.extensionEnabled !== false;
}

async function broadcastSettingsUpdated(): Promise<boolean> {
  const tabs = await chrome.tabs.query({});
  const results = await Promise.allSettled(
    tabs.map(tab => (tab.id === undefined
      ? Promise.resolve(undefined)
      : chrome.tabs.sendMessage(tab.id, settingsApplyMessage()))),
  );
  return results.some(result => result.status === 'fulfilled'
    && (result.value as { applied?: unknown } | undefined)?.applied === true);
}

async function sendToFrame<T = unknown>(
  tabId: number,
  frameId: number,
  message: unknown,
): Promise<T> {
  return chrome.tabs.sendMessage<unknown, T>(tabId, message, { frameId });
}

async function requestOriginConsent(tabId: number, origin: string): Promise<boolean> {
  return requestNativeConsent(origin, message => sendToFrame(tabId, 0, message));
}

const iframeSiteAccess = createIframeSiteAccessManager(() => updateSiteAccess());

function isOwnSender(sender: chrome.runtime.MessageSender): boolean {
  return typeof sender.id === 'string'
    && sender.id.length > 0
    && sender.id === chrome.runtime.id;
}

function isExtensionPageSender(sender: chrome.runtime.MessageSender): boolean {
  return isOwnSender(sender)
    && typeof sender.url === 'string'
    && sender.url.startsWith(chrome.runtime.getURL(''));
}

async function requestFrameSiteAccess(
  origin: string,
  sender: chrome.runtime.MessageSender,
): Promise<FrameAccessReply> {
  const tabId = sender.tab?.id;
  const requestedOrigin = parseHttpOrigin(origin);
  if (tabId === undefined || (sender.frameId ?? 0) !== 0 || !isOwnSender(sender) || !requestedOrigin) {
    return { ok: false, message: 'Player origin is not a frame of this tab.' };
  }
  const frames = await chrome.webNavigation.getAllFrames({ tabId }).catch(error => { log.debug('[Background] Frame enumeration failed', error); return null; });
  const frameOrigins = (frames ?? [])
    .map(frame => parseHttpOrigin(frame.url))
    .filter((candidate): candidate is string => candidate !== null);
  if (!frameOrigins.includes(requestedOrigin)) {
    return { ok: false, message: 'Player origin is not a frame of this tab.' };
  }
  return iframeSiteAccess.handle(origin, tabId);
}

async function checkOnboarding(): Promise<void> {
  const local = await chrome.storage.local.get(['hasCompletedOnboarding', 'siteAccessModelAcknowledged']);
  if (!shouldReopenOnboarding(local)) return;
  await chrome.tabs.create({ url: chrome.runtime.getURL('onboarding.html'), active: false });
}

const realEsrganHttpInfo = createRealEsrganHttpInfoHandler();

export async function handleBackgroundMessage(
  request: unknown,
  sender: chrome.runtime.MessageSender,
): Promise<unknown> {
  const parsed = parseRuntimeRequest(request);
  if (parsed.kind === 'unknown') return undefined;
  if (parsed.kind === 'invalid') {
    return { ok: false, ...(parsed.status ? { status: parsed.status } : {}), message: parsed.message };
  }
  const message = parsed.message;

  switch (message.type) {
    case 'ENHANCEMENT_CLAIM':
      return nativeSession.claimEnhancement(message.videoId, sender);

    case 'ENHANCEMENT_RELEASE':
      if (typeof message.videoId === 'string') {
        await nativeSession.releaseEnhancement(message.videoId, sender);
      }
      return { ok: true };

    case 'NATIVE_FALLBACK_REQUEST':
      if (!await isExtensionEnabled()) {
        return { ok: false, status: 'denied', message: 'AniWebScale is disabled.' };
      }
      return nativeSession.startNativeFallback(message, sender);

    case 'NATIVE_UPDATE_CONFIGURATION': {
      if (!await isExtensionEnabled()) {
        return { ok: false, message: 'AniWebScale is disabled.' };
      }
      try {
        await nativeSession.updateConfigurationFromControlMessage(message, sender);
        return { ok: true };
      } catch (error) {
        return { ok: false, message: errorMessage(error) };
      }
    }

    case 'NATIVE_STOP':
      return nativeSession.stopFromControlMessage(message, sender);

    case 'NATIVE_PLAYBACK_STATE':
      return nativeSession.playbackStateFromControlMessage(message, sender);

    case 'NATIVE_RESET_CONSENT':
      if (!isExtensionPageSender(sender)) {
        return { ok: false, message: 'Only extension pages may reset native consent.' };
      }
      await resetNativeConsent(message.origin);
      return { ok: true };

    case 'SETTINGS_UPDATED': {
      if (!isExtensionPageSender(sender)) {
        return { ok: false, applied: false, message: 'Only extension pages may update settings.' };
      }
      const extensionEnabled = await isExtensionEnabled();
      if (!extensionEnabled) {
        await nativeSession.disableForSettings();
        return { ok: true, applied: true };
      }
      const current = await nativeSession.store.loadActiveEnhancement();
      const nativeUpdated = current
        ? await nativeSession.refreshStoredConfiguration().catch(() => false)
        : false;
      const tabApplied = await broadcastSettingsUpdated().catch(() => false);
      return { ok: true, applied: nativeUpdated || tabApplied };
    }

    case 'SITE_ACCESS_SYNC':
      if (!isExtensionPageSender(sender)) {
        return { ok: false, message: 'Only extension pages may synchronize site access.' };
      }
      await updateSiteAccess();
      return { ok: true };

    case 'SITE_ACCESS_IFRAME_REQUEST':
      return requestFrameSiteAccess(message.origin, sender);

    case 'REALESRGAN_HTTP_INFO': {
      const senderOrigin = parseHttpOrigin(sender.origin ?? sender.url);
      if (!isOwnSender(sender) || sender.tab?.id === undefined || !senderOrigin) {
        return { ok: false, message: 'HTTP endpoint info is only available to granted content scripts.' };
      }
      if (!await isExtensionEnabled()) {
        return { ok: false, message: 'AniWebScale is disabled.' };
      }
      return realEsrganHttpInfo(senderOrigin);
    }
  }
}

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  void handleBackgroundMessage(request, sender).then(sendResponse, error => {
    log.error('[Background] Message handler failed.', error);
    sendResponse({ ok: false, message: errorMessage(error) });
  });
  return true;
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === 'loading' || changeInfo.url) {
    runBackgroundTask(nativeSession.handleTabNavigated(tabId), 'handling tab navigation');
  }
});

chrome.tabs.onRemoved.addListener(tabId => {
  runBackgroundTask(nativeSession.handleTabRemoved(tabId), 'handling tab close');
});

chrome.windows.onRemoved.addListener(windowId => {
  runBackgroundTask(nativeSession.handleWindowRemoved(windowId), 'handling capture window close');
});

chrome.runtime.onStartup.addListener(() => {
  runBackgroundTask(serialized(() => nativeSession.recoverPersistedSession()), 'recovering the persisted session on startup');
  void updateSiteAccess().catch(error => {
    log.warn('[Site access] Startup synchronization failed.', error);
  });
});

chrome.runtime.onInstalled.addListener(details => {
  runBackgroundTask(serialized(async () => {
    await nativeSession.recoverPersistedSession();
    if (details.reason === 'install' || details.reason === 'update') await checkOnboarding();
  }), 'recovering the persisted session on install');
  void updateSiteAccess().catch(error => {
    log.warn('[Site access] Installation synchronization failed.', error);
  });
});

chrome.permissions.onAdded.addListener(() => {
  void updateSiteAccess().catch(error => {
    log.warn('[Site access] Could not register scripts for newly granted access.', error);
  });
});

chrome.permissions.onRemoved.addListener(() => {
  void updateSiteAccess().catch(error => {
    log.warn('[Site access] Could not remove scripts for revoked access.', error);
  });
});

runBackgroundTask(serialized(() => nativeSession.recoverPersistedSession()), 'recovering the persisted session on evaluate');
void updateSiteAccess().catch(error => {
  log.warn('[Site access] Initial synchronization failed.', error);
});
