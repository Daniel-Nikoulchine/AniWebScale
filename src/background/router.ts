import { type NativeConfiguration } from '../native/protocol';
import { parseRuntimeRequest } from '../shared/runtime-messages';
import type { NativeFallbackRequest } from '../shared/native-fallback-request';
import type { FrameAccessReply } from './iframe-site-access';
import type { RealEsrganHttpEndpoint } from './realesrgan-http-info';
import { parseHttpOrigin } from '../shared/native-session-messages';
import type { SiteProfileChange } from '../shared/site-profile';
import type {
  NativeSessionControlMessage,
  NativeSessionIdentity,
} from '../shared/native-session-messages';

export interface BackgroundEnhancementOperations {
  claim(videoId: string, sender: chrome.runtime.MessageSender): Promise<unknown>;
  release(videoId: string, sender: chrome.runtime.MessageSender): Promise<void>;
  loadActive(): Promise<{ tabId?: number } | null>;
  clearActive(): Promise<void>;
}

export interface BackgroundNativeOperations {
  startFallback(request: NativeFallbackRequest, sender: chrome.runtime.MessageSender): Promise<unknown>;
  activeSession(): NativeSessionIdentity | null;
  hasActiveSession(): boolean;
  isControlAuthorized(message: NativeSessionControlMessage, sender: chrome.runtime.MessageSender): boolean;
  isPlaybackStateAuthorized(message: NativeSessionControlMessage, sender: chrome.runtime.MessageSender): boolean;
  isSenderAuthorized(sender: chrome.runtime.MessageSender): boolean;
  updateConfiguration(configuration: NativeConfiguration): Promise<void>;
  stopSession(reason: string, notify: boolean, restoreTab?: boolean, sessionId?: string): Promise<void>;
  sendPlaybackState(sessionId: string, playbackActive: boolean, mediaTime: number): Promise<void>;
  readConfiguration(): Promise<NativeConfiguration | null>;
}

export interface BackgroundPlatformOperations {
  serialized<T>(task: () => Promise<T>): Promise<T>;
  isExtensionEnabled(): Promise<boolean>;
  updateSiteAccess(): Promise<void>;
  requestFrameSiteAccess(origin: string, sender: chrome.runtime.MessageSender): Promise<FrameAccessReply>;
  resetConsent(origin?: string): Promise<void>;
  realEsrganHttpInfo(): Promise<RealEsrganHttpEndpoint>;
  changeSiteProfile(change: SiteProfileChange, sender: chrome.runtime.MessageSender): Promise<unknown>;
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
      case 'SITE_PROFILE_CHANGE':
        return deps.platform.changeSiteProfile(message.change, sender);
      case 'SETTINGS_CONTEXT':
        return { origin: parseHttpOrigin(sender.tab?.url) };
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
          await deps.platform.serialized(async () => {
            if (!deps.native.hasActiveSession() || !deps.native.isControlAuthorized(message, sender)) {
              throw new Error('The native configuration update did not come from the active video.');
            }
            await deps.native.updateConfiguration(message.configuration);
          });
          return { ok: true };
        } catch (error) {
          return { ok: false, message: error instanceof Error ? error.message : String(error) };
        }
      }

      case 'NATIVE_STOP':
        return deps.platform.serialized(async () => {
          if (!deps.native.hasActiveSession()) return { ok: true };
          if (!deps.native.isControlAuthorized(message, sender)) {
            return { ok: false, message: 'The native stop request did not belong to the active session.' };
          }
          await deps.native.stopSession('Stopped by the user.', true);
          return { ok: true };
        });

      case 'NATIVE_PLAYBACK_STATE':
        return deps.platform.serialized(async () => {
          const session = deps.native.activeSession();
          if (!session || !deps.native.isPlaybackStateAuthorized(message, sender)) {
            return { ok: false, message: 'Invalid native playback state.' };
          }
          await deps.native.sendPlaybackState(session.sessionId, message.playbackActive, message.mediaTime);
          return { ok: true };
        });

      case 'NATIVE_RESET_CONSENT':
        await deps.platform.resetConsent(message.origin);
        return { ok: true };

      case 'SETTINGS_UPDATED': {
        const extensionEnabled = await deps.platform.isExtensionEnabled();
        const current = await deps.enhancement.loadActive();
        if (!extensionEnabled) {
          await deps.platform.serialized(() => deps.native.stopSession('AniWebScale was disabled.', true));
          await deps.enhancement.clearActive();
          return { ok: true };
        }
        if (current && deps.native.hasActiveSession()) {
          await deps.platform.serialized(async () => {
            if (!deps.native.hasActiveSession()) return;
            const configuration = await deps.native.readConfiguration();
            if (configuration) await deps.native.updateConfiguration(configuration);
          });
        }
        return { ok: true };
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
