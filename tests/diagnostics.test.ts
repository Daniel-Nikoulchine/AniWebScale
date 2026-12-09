// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderSystemStatus } from '../src/ui/options/diagnostics';
import { NATIVE_PROTOCOL_VERSION } from '../src/native/protocol';

function installHost(kind: 'silent' | 'linux' | 'windows' | 'wrong-version') {
  const listeners = new Set<(value: unknown) => void>();
  const disconnect = vi.fn();
  const port = {
    onMessage: { addListener: (fn: (value: unknown) => void) => listeners.add(fn), removeListener: (fn: (value: unknown) => void) => listeners.delete(fn) },
    onDisconnect: { addListener: vi.fn(), removeListener: vi.fn() },
    disconnect,
    postMessage: (request: { type: string; requestId: string }) => {
      if (kind === 'silent') return;
      queueMicrotask(() => {
        const common = { requestId: request.requestId, protocolVersion: kind === 'wrong-version' ? -1 : NATIVE_PROTOCOL_VERSION };
        const reply = request.type === 'hello'
          ? { ...common, type: 'ready' }
          : { ...common, type: 'capabilities', windowsCapture: kind === 'windows', d3d11: kind === 'windows', modes: ['A', 'REALESRGAN'], qualities: ['M'], frameGeneration: false, realesrganVulkan: kind === 'linux', realesrganHttp: kind === 'linux' };
        for (const listener of [...listeners]) listener(reply);
      });
    },
  };
  vi.stubGlobal('chrome', { runtime: { connectNative: vi.fn(() => port) } });
  const platform = kind === 'silent' || kind === 'wrong-version' ? 'Win32' : 'Linux x86_64';
  vi.stubGlobal('navigator', { platform, userAgent: platform, gpu: { requestAdapter: async () => ({}) } });
  document.body.innerHTML = '<span id="webgpu-status"></span><span id="native-host-status"></span>';
  return { disconnect };
}

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('native system diagnostics', () => {
  it('detects Linux Vulkan inference from a valid host handshake', async () => {
    installHost('linux');
    const status = await renderSystemStatus();
    expect(status.native).toBe('available');
    expect(document.getElementById('native-host-status')?.textContent).toContain('Vulkan');
  });

  it('does not declare a silent host available after 300ms', async () => {
    vi.useFakeTimers();
    installHost('silent');
    const pending = renderSystemStatus();
    await vi.advanceTimersByTimeAsync(9000);
    const status = await pending;
    expect(status.native).toBe('unavailable');
  });

  it('detects Windows capture from capabilities rather than the user agent', async () => {
    const { disconnect } = installHost('windows');
    expect((await renderSystemStatus()).native).toBe('available');
    expect(document.getElementById('native-host-status')?.textContent).toContain('Windows');
    expect(disconnect).toHaveBeenCalledOnce();
  });

  it('rejects a host with an incompatible protocol', async () => {
    vi.useFakeTimers();
    installHost('wrong-version');
    const pending = renderSystemStatus();
    await vi.advanceTimersByTimeAsync(9000);
    expect((await pending).native).toBe('unavailable');
  });
});
