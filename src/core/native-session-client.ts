import { log } from '../utils/logger';
import type { NativeConfiguration } from '../native/protocol';
import type { NativeFallbackReason, NativeFallbackRequest } from '../shared/native-fallback-request';
import {
  enhancementClaimMessage,
  enhancementReleaseMessage,
  nativeFallbackRequestMessage,
  nativePlaybackStateMessage,
  nativeStopMessage,
  nativeUpdateConfigurationMessage,
  parseNativeFallbackResponse,
  parseStatusResponse,
  type ResponseEnvelope,
} from '../shared/runtime-messages';

type NativeCaptureRect = NativeFallbackRequest['videoRect'];

export interface NativeFallbackOutcome extends ResponseEnvelope {
  sessionId?: string;
}

export interface NativeSessionClient {
  claim(videoId: string): Promise<{ ok: boolean; message?: string }>;
  release(videoId: string): Promise<void>;
  requestFallback(input: {
    videoId: string;
    reason: NativeFallbackReason;
    configuration: NativeConfiguration;
    rect: NativeCaptureRect;
  }): Promise<NativeFallbackOutcome>;
  stop(input: { sessionId?: string; videoId?: string }): Promise<void>;
  hasPendingFallback(videoId: string): boolean;
  hasActiveFallback(videoId: string): boolean;
  updateConfiguration(input: {
    sessionId?: string;
    videoId?: string;
    configuration: NativeConfiguration;
  }): Promise<{ ok: boolean; message?: string }>;
  sendPlaybackState(input: {
    sessionId: string;
    videoId: string;
    playbackActive: boolean;
    mediaTime: number;
  }): Promise<void>;
}

type Send = (message: unknown) => Promise<unknown>;

export function createNativeSessionClient(send: Send = message => chrome.runtime.sendMessage(message)): NativeSessionClient {
  const pendingFallbacks = new Map<string, { stopRequested: boolean }>();
  return {
    async claim(videoId) {
      return parseStatusResponse(await send(enhancementClaimMessage(videoId)));
    },
    async release(videoId) {
      await send(enhancementReleaseMessage(videoId)).catch(error => { log.debug('[NativeSession] Release message failed', error); });
    },
    async requestFallback(input) {
      const pending = { stopRequested: false };
      const superseded = pendingFallbacks.get(input.videoId);
      if (superseded) superseded.stopRequested = true;
      pendingFallbacks.set(input.videoId, pending);
      try {
        const response = parseNativeFallbackResponse(await send(nativeFallbackRequestMessage({
          videoId: input.videoId,
          configuration: input.configuration,
          videoRect: input.rect,
        })));
        if (response.ok && pending.stopRequested) {
          if (response.sessionId !== undefined) {
            await send(nativeStopMessage({ sessionId: response.sessionId, videoId: input.videoId }))
              .catch(error => { log.debug('[NativeSession] Stop-after-fallback message failed', error); });
          }
          return {
            ok: false,
            message: 'The native renderer start was stopped before it completed.',
          };
        }
        if (!response.ok && pending.stopRequested) {
          return {
            ok: false,
            message: 'The native renderer start was stopped before it completed.',
          };
        }
        return {
          ok: response.ok,
          ...(response.sessionId !== undefined ? { sessionId: response.sessionId } : {}),
          ...(response.message !== undefined ? { message: response.message } : {}),
        };
      } finally {
        if (pendingFallbacks.get(input.videoId) === pending) {
          pendingFallbacks.delete(input.videoId);
        }
      }
    },
    async stop(input) {
      if (input.videoId !== undefined) {
        const pending = pendingFallbacks.get(input.videoId);
        if (pending) pending.stopRequested = true;
      } else {
        for (const pending of pendingFallbacks.values()) pending.stopRequested = true;
      }
      await send(nativeStopMessage(input));
    },
    hasPendingFallback(videoId) {
      return pendingFallbacks.has(videoId);
    },
    hasActiveFallback(videoId) {
      const pending = pendingFallbacks.get(videoId);
      return pending !== undefined && !pending.stopRequested;
    },
    async updateConfiguration(input) {
      return parseStatusResponse(await send(nativeUpdateConfigurationMessage(input)));
    },
    async sendPlaybackState(input) {
      await send(nativePlaybackStateMessage(input)).catch(error => { log.debug('[NativeSession] Playback-state message failed', error); });
    },
  };
}
