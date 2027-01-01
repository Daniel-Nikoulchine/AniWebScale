
import { errorMessage } from '../shared/error-message';
import { hasNativeMessagingPermission } from '../native/client';
import { NATIVE_HOST_NAME, NATIVE_PROTOCOL_VERSION } from '../native/protocol';
import { formatRealEsrganError, REALESRGAN_ERROR_CODES } from '../shared/realesrgan-error-codes';

interface RealEsrganHttpEndpointInfo {
  ok: true;
  port: number;
  token: string;
}

interface RealEsrganHttpEndpointFailure {
  ok: false;
  message: string;
}

type RealEsrganHttpEndpoint = RealEsrganHttpEndpointInfo | RealEsrganHttpEndpointFailure;

interface EventLike<T extends (...args: never[]) => void = (...args: never[]) => void> {
  addListener(listener: T): void;
  removeListener(listener: T): void;
}

interface PortLike {
  postMessage(message: unknown): void;
  disconnect(): void;
  onMessage: EventLike<(message: unknown) => void>;
  onDisconnect: EventLike<() => void>;
}

interface HttpInfoBrokerOptions {
  connectNative: () => PortLike;
  now?: () => number;
  handshakeTimeoutMs?: number;
}

const HANDSHAKE_TIMEOUT_MS = 8000;
const INFO_TTL_MS = 60_000;

export class RealEsrganHttpInfoBroker {
  private port: PortLike | null = null;
  private inFlight: Promise<RealEsrganHttpEndpoint> | null = null;
  private generation = 0;
  private info: RealEsrganHttpEndpointInfo | null = null;
  private infoAt = 0;
  private registeredOrigin: string | undefined;
  private readonly now: () => number;
  private readonly handshakeTimeoutMs: number;
  private readonly options: HttpInfoBrokerOptions;

  constructor(options: HttpInfoBrokerOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS;
  }

  async get(pageOrigin?: string, refresh = false): Promise<RealEsrganHttpEndpoint> {
    while (this.inFlight) {
      const result = await this.inFlight;
      if (!result.ok) return result;
    }
    if (!refresh && this.info && this.registeredOrigin === pageOrigin && this.now() - this.infoAt < INFO_TTL_MS) {
      return this.info;
    }
    if (refresh) this.invalidate();
    this.inFlight = this.ensureEndpoint(pageOrigin).finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private invalidate(): void {
    this.generation += 1;
    this.info = null;
    this.infoAt = 0;
    if (this.port) {
      const port = this.port;
      this.port = null;
      try { port.disconnect(); } catch { void 0; }
    }
  }

  private ensureEndpoint(pageOrigin?: string): Promise<RealEsrganHttpEndpoint> {
    if (this.port) {
      const port = this.port;
      return this.handshake(port, pageOrigin).then(outcome => {
        if (!outcome.ok && this.port === port) this.invalidate();
        return outcome;
      });
    }
    return new Promise<RealEsrganHttpEndpoint>(resolve => {
      let port: PortLike;
      try {
        port = this.options.connectNative();
      } catch (error) {
        resolve({ ok: false, message: errorMessage(error) });
        return;
      }
      port.onDisconnect.addListener(() => {
        if (this.port === port) {
          this.port = null;
          this.invalidate();
        }
      });
      const generation = this.generation;
      void this.handshake(port, pageOrigin).then(outcome => {
        if (outcome.ok && generation === this.generation) {
          this.port = port;
        } else {
          try { port.disconnect(); } catch { void 0; }
        }
        resolve(outcome);
      });
    });
  }

  private handshake(port: PortLike, pageOrigin?: string): Promise<RealEsrganHttpEndpoint> {
    return new Promise<RealEsrganHttpEndpoint>(resolve => {
      const timer = setTimeout(() => {
        cleanup();
        resolve({ ok: false, message: formatRealEsrganError(REALESRGAN_ERROR_CODES.NATIVE_HANDSHAKE_TIMEOUT,
          'native host handshake timed out') });
      }, this.handshakeTimeoutMs);

      const onMessage = (message: unknown) => {
        const reply = message as Record<string, unknown> | null;
        if (reply?.type === 'error' && hello.pageOrigin) {
          delete hello.pageOrigin;
          sendHello();
          return;
        }
        if (!reply || reply.type !== 'ready') return;
        cleanup();
        const httpPort = reply.httpPort;
        const httpToken = reply.httpToken;
        if (typeof httpPort === 'number' && httpPort > 0
            && typeof httpToken === 'string' && httpToken.length > 0) {
          this.info = { ok: true, port: httpPort, token: httpToken };
          this.infoAt = this.now();
          this.registeredOrigin = pageOrigin;
          resolve(this.info);
        } else {
          resolve({ ok: false, message: 'native host has no http transport (older host build)' });
        }
      };
      const onDisconnect = () => {
        cleanup();
        resolve({ ok: false, message: 'native host disconnected during handshake' });
      };
      const cleanup = () => {
        clearTimeout(timer);
        port.onMessage.removeListener(onMessage);
        port.onDisconnect.removeListener(onDisconnect);
      };

      const hello = {
        type: 'hello',
        protocolVersion: NATIVE_PROTOCOL_VERSION,
        requestId: `http-info-${this.now()}`,
        ...(pageOrigin ? { pageOrigin } : {}),
      };
      const sendHello = () => {
        try {
          port.postMessage(hello);
        } catch (error) {
          cleanup();
          resolve({ ok: false, message: errorMessage(error) });
        }
      };
      port.onMessage.addListener(onMessage);
      port.onDisconnect.addListener(onDisconnect);
      sendHello();
    });
  }
}

export function createRealEsrganHttpInfoHandler(): (pageOrigin: string, refresh?: boolean) => Promise<RealEsrganHttpEndpoint> {
  const broker = new RealEsrganHttpInfoBroker({
    connectNative: () => chrome.runtime.connectNative(NATIVE_HOST_NAME),
  });
  return async (pageOrigin, refresh = false) => {
    if (!await hasNativeMessagingPermission()) {
      return { ok: false, message: 'Native messaging permission has not been granted.' };
    }
    return broker.get(pageOrigin, refresh);
  };
}
