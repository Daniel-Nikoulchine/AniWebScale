import { errorMessage } from '../shared/error-message';
import {
  isNativeEvent,
  NativeErrorEvent,
  NativeEvent,
  NATIVE_HOST_NAME,
  NATIVE_PROTOCOL_VERSION,
  NativeRequest,
} from './protocol';
import { log } from '../utils/logger';

type NativeEventListener = (event: NativeEvent) => void;

interface PendingRequest {
  resolve: (event: NativeEvent) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class NativeHostUnavailableError extends Error {
  constructor(message = 'The AniWebScale native host is not installed or could not be started.') {
    super(message);
    this.name = 'NativeHostUnavailableError';
  }
}

class NativeRequestTimeoutError extends Error {
  readonly code = 'native-request-timeout';
  readonly recoverable = true;
  constructor(message: string) {
    super(message);
    this.name = 'NativeRequestTimeoutError';
  }
}

class NativeRequestError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly recoverable: boolean,
  ) {
    super(message);
    this.name = 'NativeRequestError';
  }
}

export async function hasNativeMessagingPermission(): Promise<boolean> {
  if (typeof chrome.permissions?.contains !== 'function') return true;
  try {
    return await chrome.permissions.contains({ permissions: ['nativeMessaging'] });
  } catch {
    return false;
  }
}

export async function requestNativeMessagingPermission(): Promise<boolean> {
  if (typeof chrome.permissions?.request !== 'function') return false;
  try {
    return await chrome.permissions.request({ permissions: ['nativeMessaging'] });
  } catch {
    return false;
  }
}

export class NativeMessagingClient {
  private port: chrome.runtime.Port | null = null;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly listeners = new Set<NativeEventListener>();
  private disconnectReason: string | null = null;

  get connected(): boolean {
    return this.port !== null && this.disconnectReason === null;
  }

  connect(): void {
    if (this.connected) return;

    this.disconnectReason = null;
    try {
      this.port = chrome.runtime.connectNative(NATIVE_HOST_NAME);
    } catch (error) {
      this.port = null;
      throw new NativeHostUnavailableError(errorMessage(error));
    }

    this.port.onMessage.addListener(this.handleMessage);
    this.port.onDisconnect.addListener(this.handleDisconnect);
  }

  onEvent(listener: NativeEventListener): void {
    this.listeners.add(listener);
  }

  async request<TEvent extends NativeEvent = NativeEvent>(
    request: NativeRequest,
    timeoutMs = 10_000,
  ): Promise<TEvent> {
    if (!this.connected || !this.port) {
      throw new NativeHostUnavailableError(this.disconnectReason ?? undefined);
    }

    return new Promise<TEvent>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(request.requestId);
        reject(new NativeRequestTimeoutError(`Native host timed out while handling ${request.type}.`));
      }, timeoutMs);

      this.pending.set(request.requestId, {
        resolve: event => resolve(event as TEvent),
        reject,
        timer,
      });

      try {
        this.port!.postMessage(request);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(request.requestId);
        reject(new NativeHostUnavailableError(errorMessage(error)));
      }
    });
  }

  post(request: NativeRequest): void {
    if (!this.connected || !this.port) {
      throw new NativeHostUnavailableError(this.disconnectReason ?? undefined);
    }
    this.port.postMessage(request);
  }

  disconnect(): void {
    const port = this.port;
    this.port = null;
    if (port) {
      port.onMessage.removeListener(this.handleMessage);
      port.onDisconnect.removeListener(this.handleDisconnect);
      try {
        port.disconnect();
      } catch { void 0; }
    }
    this.rejectPending(new Error('Native messaging connection closed.'));
  }

  private readonly handleMessage = (message: unknown): void => {
    if (!isNativeEvent(message)) {
      log.warn('[NativeBridge] Ignoring an invalid message from the native host.', message);
      return;
    }

    const nativeError = message.type === 'error' ? message : null;
    const requestId = 'requestId' in message ? message.requestId : undefined;
    if (requestId) {
      const pending = this.pending.get(requestId);
      if (pending) {
        clearTimeout(pending.timer);
        this.pending.delete(requestId);
        if (nativeError) {
          pending.reject(new NativeRequestError(
            nativeError.code,
            `${nativeError.code}: ${nativeError.message}`,
            nativeError.recoverable,
          ));
        } else {
          pending.resolve(message);
        }
      }
    }

    this.emit(message);
  };

  private readonly handleDisconnect = (): void => {
    const lastError = chrome.runtime.lastError;
    this.disconnectReason = lastError?.message ?? 'The native host disconnected.';
    this.port = null;
    this.rejectPending(new NativeHostUnavailableError(this.disconnectReason));

    const event: NativeErrorEvent = {
      type: 'error',
      protocolVersion: NATIVE_PROTOCOL_VERSION,
      code: 'HOST_DISCONNECTED',
      message: this.disconnectReason,
      recoverable: false,
    };
    this.emit(event);
  };

  private emit(event: NativeEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (error) {
        log.error('[NativeBridge] Native event listener failed.', error);
      }
    }
  }

  private rejectPending(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }
}

export function createRequestId(): string {
  return crypto.randomUUID();
}
