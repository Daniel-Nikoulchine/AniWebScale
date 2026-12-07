import {
  isNativeConfiguration,
  isNativeEvent,
  isNativeMediaCommandName,
  type NativeConfiguration,
  type NativeMediaCommandName,
} from '../native/protocol';
import {
  parseNativePointerPayload,
  type NativePointerPayload,
} from './native-pointer';
import {
  isNativeFallbackRequest,
  type NativeFallbackRequest,
} from './native-fallback-request';
import { isHttpOrigin } from './native-session-messages';
import type { NativeEvent } from '../native/protocol';
import { parseSiteSettings, type SiteProfileChange } from './site-profile';

export type { NativePointerPayload };



export interface EnhancementClaimRequest {
  type: 'ENHANCEMENT_CLAIM';
  videoId: string;
}

export interface EnhancementReleaseRequest {
  type: 'ENHANCEMENT_RELEASE';
  videoId?: string;
}

export interface NativeUpdateConfigurationRequest {
  type: 'NATIVE_UPDATE_CONFIGURATION';
  sessionId?: string;
  videoId?: string;
  configuration: NativeConfiguration;
}

export interface NativeStopRequest {
  type: 'NATIVE_STOP';
  sessionId?: string;
  videoId?: string;
}

export interface NativePlaybackStateRequest {
  type: 'NATIVE_PLAYBACK_STATE';
  sessionId: string;
  videoId: string;
  playbackActive: boolean;
  mediaTime: number;
}

export interface NativeResetConsentRequest {
  type: 'NATIVE_RESET_CONSENT';
  origin?: string;
}

export interface SettingsUpdatedRequest {
  type: 'SETTINGS_UPDATED';
}

export interface SiteAccessSyncRequest {
  type: 'SITE_ACCESS_SYNC';
}

export interface SiteAccessIframeRequest {
  type: 'SITE_ACCESS_IFRAME_REQUEST';
  origin: string;
}

export interface RealEsrganHttpInfoRequest {
  type: 'REALESRGAN_HTTP_INFO';
}

export type RuntimeRequest =
  | { type: 'SITE_PROFILE_CHANGE'; change: SiteProfileChange }
  | { type: 'SETTINGS_CONTEXT' }
  | EnhancementClaimRequest
  | EnhancementReleaseRequest
  | NativeFallbackRequest
  | NativeUpdateConfigurationRequest
  | NativeStopRequest
  | NativePlaybackStateRequest
  | NativeResetConsentRequest
  | SettingsUpdatedRequest
  | SiteAccessSyncRequest
  | SiteAccessIframeRequest
  | RealEsrganHttpInfoRequest;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object';
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export type RuntimeRequestParseResult =
  | { kind: 'message'; message: RuntimeRequest }
  | { kind: 'invalid'; type: string; message: string; status?: 'denied' }
  | { kind: 'unknown' };

function invalid(type: string, message: string, status?: 'denied'): RuntimeRequestParseResult {
  return { kind: 'invalid', type, message, ...(status ? { status } : {}) };
}

export function parseRuntimeRequest(value: unknown): RuntimeRequestParseResult {
  if (!isRecord(value)) return { kind: 'unknown' };
  const type = value.type;

  switch (type) {
    case 'SITE_PROFILE_CHANGE': {
      const change = value.change;
      if (!isRecord(change)) return invalid(type, 'Invalid website settings.');
      if (change.kind === 'clear') return { kind: 'message', message: { type, change: { kind: 'clear' } } };
      if (typeof change.origin !== 'string' || !isHttpOrigin(change.origin)) return invalid(type, 'Invalid website origin.');
      if (change.kind === 'remove') return { kind: 'message', message: { type, change: { kind: 'remove', origin: change.origin } } };
      if (change.kind !== 'enable' && change.kind !== 'patch') return invalid(type, 'Invalid website settings action.');
      const settings = parseSiteSettings(change.settings) ?? {};
      return { kind: 'message', message: { type, change: { kind: change.kind, origin: change.origin, settings } } };
    }
    case 'SETTINGS_CONTEXT':
      return { kind: 'message', message: { type } };
    case 'ENHANCEMENT_CLAIM': {
      const videoId = asString(value.videoId);
      return videoId !== undefined
        ? { kind: 'message', message: { type, videoId } }
        : invalid(type, 'Missing video ID.');
    }
    case 'ENHANCEMENT_RELEASE':
      return {
        kind: 'message',
        message: { type, videoId: asString(value.videoId) },
      };
    case 'NATIVE_FALLBACK_REQUEST':
      return isNativeFallbackRequest(value)
        ? { kind: 'message', message: value }
        : invalid(type, 'The native fallback request was invalid.', 'denied');
    case 'NATIVE_UPDATE_CONFIGURATION': {
      const configuration = isRecord(value.configuration)
        ? value.configuration
        : {
            mode: value.mode,
            quality: value.quality,
            frameGenerationEnabled: value.frameGenerationEnabled,
          };
      if (!isNativeConfiguration(configuration)) {
        return invalid(type, 'Invalid native enhancement configuration.');
      }
      return {
        kind: 'message',
        message: {
          type,
          sessionId: asString(value.sessionId),
          videoId: asString(value.videoId),
          configuration,
        },
      };
    }
    case 'NATIVE_STOP':
      return {
        kind: 'message',
        message: {
          type,
          sessionId: asString(value.sessionId),
          videoId: asString(value.videoId),
        },
      };
    case 'NATIVE_PLAYBACK_STATE': {
      const sessionId = asString(value.sessionId);
      const videoId = asString(value.videoId);
      const playbackActive = typeof value.playbackActive === 'boolean' ? value.playbackActive : undefined;
      const mediaTime = asFiniteNumber(value.mediaTime);
      if (sessionId === undefined || videoId === undefined
          || playbackActive === undefined || mediaTime === undefined || mediaTime < 0) {
        return invalid(type, 'Invalid native playback state.');
      }
      return {
        kind: 'message',
        message: { type, sessionId, videoId, playbackActive, mediaTime },
      };
    }
    case 'NATIVE_RESET_CONSENT': {
      const origin = asString(value.origin);
      if (origin !== undefined && !isHttpOrigin(origin)) return invalid(type, 'Invalid consent origin.');
      return { kind: 'message', message: { type, origin } };
    }
    case 'SETTINGS_UPDATED':
      return { kind: 'message', message: { type } };
    case 'SITE_ACCESS_SYNC':
      return { kind: 'message', message: { type } };
    case 'SITE_ACCESS_IFRAME_REQUEST': {
      const origin = asString(value.origin);
      return origin !== undefined && isHttpOrigin(origin)
        ? { kind: 'message', message: { type, origin } }
        : invalid(type, 'Invalid player origin.');
    }
    case 'REALESRGAN_HTTP_INFO':
      return { kind: 'message', message: { type } };
    default:
      return { kind: 'unknown' };
  }
}


export interface Anime4kForceStopMessage {
  type: 'ANIME4K_FORCE_STOP';
  videoId: string;
}

export interface NativeConsentRequestMessage {
  type: 'NATIVE_CONSENT_REQUEST';
  origin?: string;
}

export interface NativePrepareFullscreenMessage {
  type: 'NATIVE_PREPARE_FULLSCREEN';
  sessionId: string;
  nonce: string;
  videoId?: string;
}

export interface NativeMeasureFullscreenMessage {
  type: 'NATIVE_MEASURE_FULLSCREEN';
  sessionId?: string;
  videoId?: string;
}

export interface NativeSetTitleNonceMessage {
  type: 'NATIVE_SET_TITLE_NONCE';
  sessionId: string;
  nonce: string;
  captureKind?: string;
}

export interface NativeRestoreSessionMessage {
  type: 'NATIVE_RESTORE_SESSION';
  sessionId?: string;
  nonce?: string;
  originalTitle?: string;
}

export interface NativeRestoreTitleMessage {
  type: 'NATIVE_RESTORE_TITLE';
  sessionId?: string;
  nonce?: string;
  originalTitle?: string;
}

export interface NativePointerEventMessage extends NativePointerPayload {
  type: 'NATIVE_POINTER_EVENT';
}

export interface NativeMediaCommandEventMessage {
  type: 'NATIVE_MEDIA_COMMAND_EVENT';
  command: NativeMediaCommandName;
  value?: number;
}

export interface NativeSessionEventMessage {
  type: 'NATIVE_SESSION_EVENT';
  event: NativeEvent;
}

export interface SiteAccessResultMessage {
  type: 'SITE_ACCESS_RESULT';
  origin: string;
  outcome: 'granted' | 'denied' | 'failed';
  applied?: boolean;
}

export type FrameMessage =
  | { type: 'ANIME4K_DIAGNOSTICS' }
  | Anime4kForceStopMessage
  | NativeConsentRequestMessage
  | NativePrepareFullscreenMessage
  | NativeMeasureFullscreenMessage
  | NativeSetTitleNonceMessage
  | NativeRestoreSessionMessage
  | NativeRestoreTitleMessage
  | NativePointerEventMessage
  | NativeMediaCommandEventMessage
  | NativeSessionEventMessage
  | SiteAccessResultMessage;

export type FrameMessageParseResult =
  | { kind: 'message'; message: FrameMessage }
  | { kind: 'invalid'; type: string; message: string }
  | { kind: 'unknown' };

function frameInvalid(type: string, message: string): FrameMessageParseResult {
  return { kind: 'invalid', type, message };
}

export function parseFrameMessage(value: unknown): FrameMessageParseResult {
  if (!isRecord(value)) return { kind: 'unknown' };
  const type = value.type;

  switch (type) {
    case 'ANIME4K_DIAGNOSTICS':
      return { kind: 'message', message: { type } };
    case 'ANIME4K_FORCE_STOP': {
      const videoId = asString(value.videoId);
      if (videoId === undefined) return frameInvalid(type, 'Force-stop without a video id.');
      return { kind: 'message', message: { type, videoId } };
    }
    case 'NATIVE_CONSENT_REQUEST':
      return { kind: 'message', message: { type, origin: asString(value.origin) } };
    case 'NATIVE_PREPARE_FULLSCREEN': {
      const sessionId = asString(value.sessionId);
      const nonce = asString(value.nonce);
      if (sessionId === undefined || nonce === undefined) {
        return frameInvalid(type, 'Invalid native session.');
      }
      return { kind: 'message', message: { type, sessionId, nonce, videoId: asString(value.videoId) } };
    }
    case 'NATIVE_MEASURE_FULLSCREEN':
      return {
        kind: 'message',
        message: { type, sessionId: asString(value.sessionId), videoId: asString(value.videoId) },
      };
    case 'NATIVE_SET_TITLE_NONCE': {
      const sessionId = asString(value.sessionId);
      const nonce = asString(value.nonce);
      if (sessionId === undefined || nonce === undefined) {
        return frameInvalid(type, 'Invalid native session.');
      }
      return { kind: 'message', message: { type, sessionId, nonce, captureKind: asString(value.captureKind) } };
    }
    case 'NATIVE_RESTORE_SESSION':
      return {
        kind: 'message',
        message: {
          type,
          sessionId: asString(value.sessionId),
          nonce: asString(value.nonce),
          originalTitle: asString(value.originalTitle),
        },
      };
    case 'NATIVE_RESTORE_TITLE':
      return {
        kind: 'message',
        message: {
          type,
          sessionId: asString(value.sessionId),
          nonce: asString(value.nonce),
          originalTitle: asString(value.originalTitle),
        },
      };
    case 'NATIVE_POINTER_EVENT': {
      const payload = parseNativePointerPayload(value);
      return payload
        ? { kind: 'message', message: { type, ...payload } }
        : frameInvalid(type, 'Invalid native pointer event.');
    }
    case 'NATIVE_MEDIA_COMMAND_EVENT': {
      if (!isNativeMediaCommandName(value.command)) return frameInvalid(type, 'Invalid media command.');
      return {
        kind: 'message',
        message: {
          type,
          command: value.command,
          value: asFiniteNumber(value.value),
        },
      };
    }
    case 'NATIVE_SESSION_EVENT': {
      if (!isNativeEvent(value.event)) return frameInvalid(type, 'Invalid native session event.');
      return { kind: 'message', message: { type, event: value.event } };
    }
    case 'SITE_ACCESS_RESULT': {
      const outcome = value.outcome === 'granted' || value.outcome === 'denied' ? value.outcome : 'failed';
      return {
        kind: 'message',
        message: {
          type,
          origin: asString(value.origin) ?? '',
          outcome,
          ...(typeof value.applied === 'boolean' ? { applied: value.applied } : {}),
        },
      };
    }
    default:
      return { kind: 'unknown' };
  }
}


export {
  enhancementClaimMessage,
  enhancementReleaseMessage,
  nativeStopMessage,
  nativeUpdateConfigurationMessage,
  nativePlaybackStateMessage,
  nativeFallbackRequestMessage,
  settingsUpdatedMessage,
  siteAccessSyncMessage,
  siteAccessIframeRequestMessage,
  siteAccessResultMessage,
  nativeResetConsentMessage,
  realEsrganHttpInfoMessage,
  nativeConsentRequestMessage,
  anime4kForceStopMessage,
  nativePrepareFullscreenMessage,
  nativeMeasureFullscreenMessage,
  nativeSetTitleNonceMessage,
  nativeRestoreSessionMessage,
  nativeRestoreTitleMessage,
  nativePointerEventMessage,
  nativeMediaCommandEventMessage,
  nativeSessionEventMessage,
} from './runtime-message-builders';


export interface ResponseEnvelope {
  ok: boolean;
  message?: string;
}

type EnvelopeAbsence = 'ok' | 'refuse';

function readResponseEnvelope(
  value: unknown,
  absence: EnvelopeAbsence,
): { envelope: ResponseEnvelope; record: Record<string, unknown> | null } {
  if (!value || typeof value !== 'object') {
    return { envelope: { ok: absence === 'ok' }, record: null };
  }
  const record = value as Record<string, unknown>;
  return {
    envelope: {
      ok: absence === 'ok' ? record.ok !== false : record.ok === true,
      ...(typeof record.message === 'string' ? { message: record.message } : {}),
    },
    record,
  };
}

export type StatusResponse = ResponseEnvelope;

export function parseStatusResponse(value: unknown): StatusResponse {
  return readResponseEnvelope(value, 'ok').envelope;
}

export interface SiteAccessIframeResponseValue extends ResponseEnvelope {
  outcome?: 'injected' | 'prompting' | 'suppressed';
}

export function parseSiteAccessIframeResponse(value: unknown): SiteAccessIframeResponseValue {
  const { envelope, record } = readResponseEnvelope(value, 'refuse');
  const outcome = record?.outcome;
  return {
    ...envelope,
    ...(outcome === 'injected' || outcome === 'prompting' || outcome === 'suppressed'
      ? { outcome }
      : {}),
  };
}

export interface NativeFallbackResponseValue extends ResponseEnvelope {
  status?: 'started' | 'unavailable' | 'denied';
  sessionId?: string;
}

export function parseNativeFallbackResponse(value: unknown): NativeFallbackResponseValue {
  const { envelope, record } = readResponseEnvelope(value, 'refuse');
  const status = record?.status;
  return {
    ...envelope,
    ...(status === 'started' || status === 'unavailable' || status === 'denied'
      ? { status }
      : {}),
    ...(typeof record?.sessionId === 'string' ? { sessionId: record.sessionId } : {}),
  };
}
