import { createRequestId } from './native/client';
import { NATIVE_PROTOCOL_VERSION, type NativeConfiguration } from './native/protocol';
import {
  parseHttpOrigin,
  resolveNativeMessageOrigin,
} from './shared/native-session-messages';

export function generateNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

export function sourceOrigin(sender: chrome.runtime.MessageSender): string | null {
  return resolveNativeMessageOrigin({
    origin: sender.origin,
    url: sender.url,
    tabUrl: sender.tab?.url,
  });
}

export function topLevelOrigin(sender: chrome.runtime.MessageSender): string | null {
  return parseHttpOrigin(sender.tab?.url);
}

export function nativeRequestBase(): {
  protocolVersion: typeof NATIVE_PROTOCOL_VERSION;
  requestId: string;
} {
  return { protocolVersion: NATIVE_PROTOCOL_VERSION, requestId: createRequestId() };
}

export function nativeConfigurationBody(configuration: NativeConfiguration): {
  mode: NativeConfiguration['mode'];
  quality: NativeConfiguration['quality'];
  frameGenerationEnabled: boolean;
} {
  return {
    mode: configuration.mode,
    quality: configuration.quality,
    frameGenerationEnabled: configuration.frameGenerationEnabled,
  };
}
