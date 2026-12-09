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
import type { NativeEvent } from '../native/protocol';

export type { NativePointerPayload };



interface EnhancementClaimRequest {
  type: 'ENHANCEMENT_CLAIM';
  videoId: string;
}

interface EnhancementReleaseRequest {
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

interface NativeResetConsentRequest {
  type: 'NATIVE_RESET_CONSENT';
  origin?: string;
}

interface SettingsUpdatedRequest {
  type: 'SETTINGS_UPDATED';
}

interface SiteAccessSyncRequest {
  type: 'SITE_ACCESS_SYNC';
}

interface SiteAccessIframeRequest {
  type: 'SITE_ACCESS_IFRAME_REQUEST';
  origin: string;
}

interface RealEsrganHttpInfoRequest {
  type: 'REALESRGAN_HTTP_INFO';
}

type RuntimeRequest =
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

type RuntimeRequestParseResult =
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
    case 'ENHANCEMENT_CLAIM': {
      const videoId = asString(value.videoId);
      return videoId !== undefined
        ? { kind: 'message', message: { type, videoId } }
        : invalid(type, 'Missing video ID.');
    }
    case 'ENHANCEMENT_RELEASE': {
      const videoId = asString(value.videoId);
      return {
        kind: 'message',
        message: { type, ...(videoId !== undefined ? { videoId } : {}) },
      };
    }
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
      const sessionId = asString(value.sessionId);
      const videoId = asString(value.videoId);
      return {
        kind: 'message',
        message: {
          type,
          ...(sessionId !== undefined ? { sessionId } : {}),
          ...(videoId !== undefined ? { videoId } : {}),
          configuration,
        },
      };
    }
    case 'NATIVE_STOP': {
      const sessionId = asString(value.sessionId);
      const videoId = asString(value.videoId);
      return {
        kind: 'message',
        message: {
          type,
          ...(sessionId !== undefined ? { sessionId } : {}),
          ...(videoId !== undefined ? { videoId } : {}),
        },
      };
    }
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
      return { kind: 'message', message: { type, ...(origin !== undefined ? { origin } : {}) } };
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


interface Anime4kForceStopMessage {
  type: 'ANIME4K_FORCE_STOP';
  videoId: string;
}

interface NativeConsentRequestMessage {
  type: 'NATIVE_CONSENT_REQUEST';
  origin?: string;
}

interface NativePrepareFullscreenMessage {
  type: 'NATIVE_PREPARE_FULLSCREEN';
  sessionId: string;
  nonce: string;
  videoId?: string;
}

interface NativeMeasureFullscreenMessage {
  type: 'NATIVE_MEASURE_FULLSCREEN';
  sessionId?: string;
  videoId?: string;
}

interface NativeSetTitleNonceMessage {
  type: 'NATIVE_SET_TITLE_NONCE';
  sessionId: string;
  nonce: string;
}

interface NativeRestoreSessionMessage {
  type: 'NATIVE_RESTORE_SESSION';
  sessionId?: string;
  nonce?: string;
  originalTitle?: string;
}

interface NativeRestoreTitleMessage {
  type: 'NATIVE_RESTORE_TITLE';
  sessionId?: string;
  nonce?: string;
  originalTitle?: string;
}

interface NativePointerEventMessage extends NativePointerPayload {
  type: 'NATIVE_POINTER_EVENT';
}

interface NativeMediaCommandEventMessage {
  type: 'NATIVE_MEDIA_COMMAND_EVENT';
  command: NativeMediaCommandName;
  value?: number;
}

interface NativeSessionEventMessage {
  type: 'NATIVE_SESSION_EVENT';
  event: NativeEvent;
}

interface SiteAccessResultMessage {
  type: 'SITE_ACCESS_RESULT';
  origin: string;
  outcome: 'granted' | 'denied' | 'failed';
  applied?: boolean;
}

interface SettingsApplyMessage {
  type: 'SETTINGS_APPLY';
}

type FrameMessage =
  | { type: 'ANIME4K_DIAGNOSTICS' }
  | SettingsApplyMessage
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

type FrameMessageParseResult =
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
    case 'SETTINGS_APPLY':
      return { kind: 'message', message: { type } };
    case 'ANIME4K_FORCE_STOP': {
      const videoId = asString(value.videoId);
      if (videoId === undefined) return frameInvalid(type, 'Force-stop without a video id.');
      return { kind: 'message', message: { type, videoId } };
    }
    case 'NATIVE_CONSENT_REQUEST': {
      const origin = asString(value.origin);
      return { kind: 'message', message: { type, ...(origin !== undefined ? { origin } : {}) } };
    }
    case 'NATIVE_PREPARE_FULLSCREEN': {
      const sessionId = asString(value.sessionId);
      const nonce = asString(value.nonce);
      if (sessionId === undefined || nonce === undefined) {
        return frameInvalid(type, 'Invalid native session.');
      }
      const videoId = asString(value.videoId);
      return { kind: 'message', message: { type, sessionId, nonce, ...(videoId !== undefined ? { videoId } : {}) } };
    }
    case 'NATIVE_MEASURE_FULLSCREEN': {
      const sessionId = asString(value.sessionId);
      const videoId = asString(value.videoId);
      return {
        kind: 'message',
        message: {
          type,
          ...(sessionId !== undefined ? { sessionId } : {}),
          ...(videoId !== undefined ? { videoId } : {}),
        },
      };
    }
    case 'NATIVE_SET_TITLE_NONCE': {
      const sessionId = asString(value.sessionId);
      const nonce = asString(value.nonce);
      if (sessionId === undefined || nonce === undefined) {
        return frameInvalid(type, 'Invalid native session.');
      }
      return { kind: 'message', message: { type, sessionId, nonce } };
    }
    case 'NATIVE_RESTORE_SESSION': {
      const sessionId = asString(value.sessionId);
      const nonce = asString(value.nonce);
      const originalTitle = asString(value.originalTitle);
      return {
        kind: 'message',
        message: {
          type,
          ...(sessionId !== undefined ? { sessionId } : {}),
          ...(nonce !== undefined ? { nonce } : {}),
          ...(originalTitle !== undefined ? { originalTitle } : {}),
        },
      };
    }
    case 'NATIVE_RESTORE_TITLE': {
      const sessionId = asString(value.sessionId);
      const nonce = asString(value.nonce);
      const originalTitle = asString(value.originalTitle);
      return {
        kind: 'message',
        message: {
          type,
          ...(sessionId !== undefined ? { sessionId } : {}),
          ...(nonce !== undefined ? { nonce } : {}),
          ...(originalTitle !== undefined ? { originalTitle } : {}),
        },
      };
    }
    case 'NATIVE_POINTER_EVENT': {
      const payload = parseNativePointerPayload(value);
      return payload
        ? { kind: 'message', message: { type, ...payload } }
        : frameInvalid(type, 'Invalid native pointer event.');
    }
    case 'NATIVE_MEDIA_COMMAND_EVENT': {
      if (!isNativeMediaCommandName(value.command)) return frameInvalid(type, 'Invalid media command.');
      const mediaValue = asFiniteNumber(value.value);
      return {
        kind: 'message',
        message: {
          type,
          command: value.command,
          ...(mediaValue !== undefined ? { value: mediaValue } : {}),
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


export function enhancementClaimMessage(videoId: string): EnhancementClaimRequest {
  return { type: 'ENHANCEMENT_CLAIM', videoId };
}

export function enhancementReleaseMessage(videoId?: string): EnhancementReleaseRequest {
  return { type: 'ENHANCEMENT_RELEASE', ...(videoId !== undefined ? { videoId } : {}) };
}

export function nativeStopMessage(ids: { sessionId?: string; videoId?: string } = {}): NativeStopRequest {
  return { type: 'NATIVE_STOP', ...ids };
}

export function nativeUpdateConfigurationMessage(payload: {
  sessionId?: string;
  videoId?: string;
  configuration: NativeConfiguration;
}): NativeUpdateConfigurationRequest {
  return { type: 'NATIVE_UPDATE_CONFIGURATION', ...payload };
}

export function nativePlaybackStateMessage(state: {
  sessionId: string;
  videoId: string;
  playbackActive: boolean;
  mediaTime: number;
}): NativePlaybackStateRequest {
  return { type: 'NATIVE_PLAYBACK_STATE', ...state };
}

export function nativeFallbackRequestMessage(
  request: Omit<NativeFallbackRequest, 'type'>,
): NativeFallbackRequest {
  return { type: 'NATIVE_FALLBACK_REQUEST', ...request };
}

export function settingsUpdatedMessage(): SettingsUpdatedRequest {
  return { type: 'SETTINGS_UPDATED' };
}

export function settingsApplyMessage(): SettingsApplyMessage {
  return { type: 'SETTINGS_APPLY' };
}

export function siteAccessSyncMessage(): SiteAccessSyncRequest {
  return { type: 'SITE_ACCESS_SYNC' };
}

export function siteAccessIframeRequestMessage(origin: string): SiteAccessIframeRequest {
  return { type: 'SITE_ACCESS_IFRAME_REQUEST', origin };
}

export function siteAccessResultMessage(payload: {
  origin: string;
  outcome: 'granted' | 'denied' | 'failed';
  applied?: boolean;
}): SiteAccessResultMessage {
  return { type: 'SITE_ACCESS_RESULT', ...payload };
}

export function nativeResetConsentMessage(origin?: string): NativeResetConsentRequest {
  return { type: 'NATIVE_RESET_CONSENT', ...(origin !== undefined ? { origin } : {}) };
}

export function nativeConsentRequestMessage(origin?: string): NativeConsentRequestMessage {
  return { type: 'NATIVE_CONSENT_REQUEST', ...(origin !== undefined ? { origin } : {}) };
}

export function anime4kForceStopMessage(videoId: string): Anime4kForceStopMessage {
  return { type: 'ANIME4K_FORCE_STOP', videoId };
}

export function nativePrepareFullscreenMessage(payload: {
  sessionId: string;
  nonce: string;
  videoId?: string;
}): NativePrepareFullscreenMessage {
  return { type: 'NATIVE_PREPARE_FULLSCREEN', ...payload };
}

export function nativeMeasureFullscreenMessage(payload: {
  sessionId?: string;
  videoId?: string;
} = {}): NativeMeasureFullscreenMessage {
  return { type: 'NATIVE_MEASURE_FULLSCREEN', ...payload };
}

export function nativeSetTitleNonceMessage(payload: {
  sessionId: string;
  nonce: string;
}): NativeSetTitleNonceMessage {
  return { type: 'NATIVE_SET_TITLE_NONCE', ...payload };
}

export function nativeRestoreSessionMessage(payload: {
  sessionId?: string;
  nonce?: string;
  originalTitle?: string;
} = {}): NativeRestoreSessionMessage {
  return { type: 'NATIVE_RESTORE_SESSION', ...payload };
}

export function nativeRestoreTitleMessage(payload: {
  sessionId?: string;
  nonce?: string;
  originalTitle?: string;
} = {}): NativeRestoreTitleMessage {
  return { type: 'NATIVE_RESTORE_TITLE', ...payload };
}

export function nativePointerEventMessage(payload: NativePointerPayload): NativePointerEventMessage {
  return { ...payload, type: 'NATIVE_POINTER_EVENT' };
}

export function nativeMediaCommandEventMessage(
  command: NativeMediaCommandName,
  value?: number,
): NativeMediaCommandEventMessage {
  return { type: 'NATIVE_MEDIA_COMMAND_EVENT', command, ...(value !== undefined ? { value } : {}) };
}

export function nativeSessionEventMessage(event: NativeEvent): NativeSessionEventMessage {
  return { type: 'NATIVE_SESSION_EVENT', event };
}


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

type StatusResponse = ResponseEnvelope;

export function parseStatusResponse(value: unknown): StatusResponse {
  return readResponseEnvelope(value, 'ok').envelope;
}

interface SettingsUpdatedResponseValue extends ResponseEnvelope {
  applied?: boolean;
}

export function parseSettingsUpdatedResponse(value: unknown): SettingsUpdatedResponseValue {
  const { envelope, record } = readResponseEnvelope(value, 'ok');
  return {
    ...envelope,
    ...(typeof record?.applied === 'boolean' ? { applied: record.applied } : {}),
  };
}

interface SiteAccessIframeResponseValue extends ResponseEnvelope {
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

interface NativeFallbackResponseValue extends ResponseEnvelope {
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

interface NativeSessionIdentity {
  sessionId: string;
  tabId: number;
  frameId: number;
  videoId: string;
}

interface NativeMessageSenderIdentity {
  tabId?: number | undefined;
  frameId?: number | undefined;
}

export interface NativeSessionControlMessage {
  sessionId?: unknown;
  videoId?: unknown;
}

interface NativeMessageOriginSource {
  origin?: string | undefined;
  url?: string | undefined;
  tabUrl?: string | undefined;
}

export function parseNativeConsentResponse(value: unknown): boolean | null {
  if (!value || typeof value !== 'object') return null;
  const allowed = (value as { allowed?: unknown }).allowed;
  return typeof allowed === 'boolean' ? allowed : null;
}

export function parseHttpOrigin(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : null;
  } catch {
    return null;
  }
}

export function isHttpOrigin(value: unknown): value is string {
  return typeof value === 'string' && parseHttpOrigin(value) === value;
}

export function hostnameForOrigin(origin: string): string {
  try {
    return new URL(origin).hostname;
  } catch {
    return origin;
  }
}

export function resolveNativeMessageOrigin(source: NativeMessageOriginSource): string | null {
  if (source.origin !== undefined) return parseHttpOrigin(source.origin);
  if (source.url !== undefined) return parseHttpOrigin(source.url);
  return parseHttpOrigin(source.tabUrl);
}

export function isNativeSessionControlAuthorized(
  session: NativeSessionIdentity,
  message: NativeSessionControlMessage,
  sender: NativeMessageSenderIdentity,
): boolean {
  if (sender.tabId !== session.tabId) return false;

  const hasSessionId = typeof message.sessionId === 'string';
  const hasVideoId = typeof message.videoId === 'string';
  if (!hasSessionId && !hasVideoId) return false;

  const frameId = sender.frameId ?? 0;
  if (message.sessionId !== undefined) {
    if (!hasSessionId || message.sessionId !== session.sessionId) return false;
    if (frameId !== 0 && frameId !== session.frameId) return false;
  }
  if (message.videoId !== undefined) {
    if (!hasVideoId || message.videoId !== session.videoId || frameId !== session.frameId) return false;
  }
  return true;
}

export function isNativePlaybackStateAuthorized(
  session: NativeSessionIdentity,
  message: NativeSessionControlMessage,
  sender: NativeMessageSenderIdentity,
): boolean {
  return typeof message.sessionId === 'string'
    && typeof message.videoId === 'string'
    && isNativeSessionControlAuthorized(session, message, sender);
}
