import { parseRuntimeRequest } from '../shared/runtime-messages';
import type { NativeFallbackRequest } from '../shared/native-fallback-request';
import type { FrameAccessReply } from './iframe-site-access';
import type { RealEsrganHttpEndpoint } from './realesrgan-http-info';
import type {
  NativePlaybackStateRequest,
  NativeStopRequest,
  NativeUpdateConfigurationRequest,
} from '../shared/runtime-messages';

export interface BackgroundEnhancementOperations {
  claim(videoId: string, sender: chrome.runtime.MessageSender): Promise<unknown>;
  release(videoId: string, sender: chrome.runtime.MessageSender): Promise<void>;
  loadActive(): Promise<{ tabId?: number } | null>;
}

export interface BackgroundNativeOperations {
  startFallback(request: NativeFallbackRequest, sender: chrome.runtime.MessageSender): Promise<unknown>;
  stopFromControlMessage(message: NativeStopRequest, sender: chrome.runtime.MessageSender): Promise<unknown>;
  updateConfigurationFromControlMessage(message: NativeUpdateConfigurationRequest, sender: chrome.runtime.MessageSender): Promise<void>;
  playbackStateFromControlMessage(message: NativePlaybackStateRequest, sender: chrome.runtime.MessageSender): Promise<unknown>;
  refreshStoredConfiguration(): Promise<boolean>;
  disableForSettings(): Promise<void>;
}

export interface BackgroundPlatformOperations {
  serialized<T>(task: () => Promise<T>): Promise<T>;
  isExtensionEnabled(): Promise<boolean>;
  broadcastSettingsUpdated(): Promise<boolean>;
  updateSiteAccess(): Promise<void>;
  requestFrameSiteAccess(origin: string, sender: chrome.runtime.MessageSender): Promise<FrameAccessReply>;
  resetConsent(origin?: string): Promise<void>;
  realEsrganHttpInfo(): Promise<RealEsrganHttpEndpoint>;
}

export interface BackgroundRouterDependencies {
  enhancement: BackgroundEnhancementOperations;
  native: BackgroundNativeOperations;
  platform: BackgroundPlatformOperations;
}

export type BackgroundMessageHandler = (
  request: unknown,
  sender: chrome.runtime.MessageSender,
) => Promise<unknown>;

export function createBackgroundRouter(deps: BackgroundRouterDependencies): BackgroundMessageHandler {
  return async function handleMessage(request: unknown, sender: chrome.runtime.MessageSender): Promise<unknown> {
    const parsed = parseRuntimeRequest(request);
    if (parsed.kind === 'unknown') return undefined;
    if (parsed.kind === 'invalid') {
      return { ok: false, ...(parsed.status ? { status: parsed.status } : {}), message: parsed.message };
    }
    const message = parsed.message;

    switch (message.type) {
      case 'ENHANCEMENT_CLAIM':
        return deps.enhancement.claim(message.videoId, sender);

      case 'ENHANCEMENT_RELEASE':
        if (typeof message.videoId === 'string') {
          await deps.enhancement.release(message.videoId, sender);
        }
        return { ok: true };

      case 'NATIVE_FALLBACK_REQUEST':
        if (!await deps.platform.isExtensionEnabled()) {
          return { ok: false, status: 'denied', message: 'AniWebScale is disabled.' };
        }
        return deps.native.startFallback(message, sender);

      case 'NATIVE_UPDATE_CONFIGURATION': {
        if (!await deps.platform.isExtensionEnabled()) {
          return { ok: false, message: 'AniWebScale is disabled.' };
        }
        try {
          await deps.native.updateConfigurationFromControlMessage(message, sender);
          return { ok: true };
        } catch (error) {
          return { ok: false, message: error instanceof Error ? error.message : String(error) };
        }
      }

      case 'NATIVE_STOP':
        return deps.native.stopFromControlMessage(message, sender);

      case 'NATIVE_PLAYBACK_STATE':
        return deps.native.playbackStateFromControlMessage(message, sender);

      case 'NATIVE_RESET_CONSENT':
        await deps.platform.resetConsent(message.origin);
        return { ok: true };

      case 'SETTINGS_UPDATED': {
        const extensionEnabled = await deps.platform.isExtensionEnabled();
        if (!extensionEnabled) {
          await deps.native.disableForSettings();
          return { ok: true, applied: true };
        }
        const current = await deps.enhancement.loadActive();
        const nativeUpdated = current
          ? await deps.native.refreshStoredConfiguration().catch(() => false)
          : false;
        const tabApplied = await deps.platform.broadcastSettingsUpdated().catch(() => false);
        return { ok: true, applied: nativeUpdated || tabApplied };
      }

      case 'SITE_ACCESS_SYNC':
        await deps.platform.updateSiteAccess();
        return { ok: true };

      case 'SITE_ACCESS_IFRAME_REQUEST':
        return deps.platform.requestFrameSiteAccess(message.origin, sender);

      case 'REALESRGAN_HTTP_INFO':
        return deps.platform.realEsrganHttpInfo();
    }
  };
}
