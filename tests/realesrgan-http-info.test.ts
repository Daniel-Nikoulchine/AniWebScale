import { describe, expect, it, vi } from 'vitest';
import { RealEsrganHttpInfoBroker } from '../src/background/realesrgan-http-info';

interface FakePort {
  posts: unknown[];
  disconnected: boolean;
  answerHellos: boolean;
  postMessage(message: unknown): void;
  disconnect(): void;
  onMessage: {
    addListener(listener: (message: unknown) => void): void;
    removeListener(listener: (message: unknown) => void): void;
  };
  onDisconnect: {
    addListener(listener: () => void): void;
    removeListener(listener: () => void): void;
  };
}

function fakePort(answerHellos: boolean, legacy = false): FakePort {
  const messageListeners = new Set<(message: unknown) => void>();
  const port: FakePort = {
    posts: [],
    disconnected: false,
    answerHellos,
    postMessage(message: unknown) {
      port.posts.push(structuredClone(message));
      if (port.answerHellos) {
        queueMicrotask(() => {
          for (const listener of [...messageListeners]) {
            listener(legacy && message && typeof message === 'object' && 'pageOrigin' in message
              ? { type: 'error' }
              : { type: 'ready', httpPort: 17321, httpToken: 'token-abc' });
          }
        });
      }
    },
    disconnect() {
      port.disconnected = true;
    },
    onMessage: {
      addListener: (listener: (message: unknown) => void) => { messageListeners.add(listener); },
      removeListener: (listener: (message: unknown) => void) => { messageListeners.delete(listener); },
    },
    onDisconnect: {
      addListener: () => undefined,
      removeListener: () => undefined,
    },
  };
  return port;
}

describe('RealEsrganHttpInfoBroker hung-host recovery', () => {
  it('registers concurrent page origins separately on the same host', async () => {
    const port = fakePort(true);
    const broker = new RealEsrganHttpInfoBroker({ connectNative: () => port });
    const results = await Promise.all([
      broker.get('https://first.example'),
      broker.get('https://second.example'),
      broker.get('https://second.example'),
    ]);
    expect(results.every(result => result.ok)).toBe(true);
    expect(port.posts).toMatchObject([
      { type: 'hello', pageOrigin: 'https://first.example' },
      { type: 'hello', pageOrigin: 'https://second.example' },
    ]);
  });

  it('keeps the host connected while pages stream without asking again', async () => {
    vi.useFakeTimers();
    try {
      const port = fakePort(true);
      const broker = new RealEsrganHttpInfoBroker({ connectNative: () => port });
      await broker.get('https://player.example');
      await vi.advanceTimersByTimeAsync(600_000);
      expect(port.disconnected).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries a rejected hello without the optional origin for legacy hosts', async () => {
    const port = fakePort(true, true);
    const broker = new RealEsrganHttpInfoBroker({ connectNative: () => port });
    expect(await broker.get('https://player.example')).toMatchObject({ ok: true });
    expect(port.posts).toHaveLength(2);
    expect(port.posts[1]).not.toHaveProperty('pageOrigin');
  });

  it('drops the cached port after a failed re-handshake and reconnects', async () => {
    let now = 1_000_000;
    let connects = 0;
    const ports: FakePort[] = [];
    const broker = new RealEsrganHttpInfoBroker({
      now: () => now,
      handshakeTimeoutMs: 20,
      connectNative: () => {
        connects += 1;
        const port = fakePort(true);
        ports.push(port);
        return port;
      },
    });

    const first = await broker.get();
    expect(first).toEqual({ ok: true, port: 17321, token: 'token-abc' });
    expect(connects).toBe(1);

    ports[0]!.answerHellos = false;
    now += 61_000;
    const hung = await broker.get();
    expect(hung.ok).toBe(false);
    expect(ports[0]!.disconnected).toBe(true);

    const recovered = await broker.get();
    expect(recovered).toEqual({ ok: true, port: 17321, token: 'token-abc' });
    expect(connects).toBe(2);
  });

  it('keeps serving the cached endpoint inside the TTL without reconnecting', async () => {
    let connects = 0;
    const broker = new RealEsrganHttpInfoBroker({
      handshakeTimeoutMs: 20,
      connectNative: () => {
        connects += 1;
        return fakePort(true);
      },
    });

    expect(await broker.get()).toMatchObject({ ok: true });
    expect(await broker.get()).toMatchObject({ ok: true });
    expect(connects).toBe(1);
  });
});
