import { E2E_BRIDGE_ACTIONS, E2E_BRIDGE_MESSAGE, E2E_KNOBS, knobStorageFromBridge } from '../shared/realesrgan-e2e-knobs.js';
import { getAllManagedVideos, getEnhancer } from './video-manager';
import type { VideoEnhancer } from './video-enhancer';
import type { RenderStats } from '../types';

const E2E_LOG_BUFFER: string[] = [];
const E2E_LOG_BUFFER_CAP = 2000;

function safeLogArg(value: unknown): string {
  try {
    const message = (value as { message?: unknown })?.message;
    if (typeof message === 'string' && message.length > 0) return message;
  } catch { void 0; }
  try {
    return String(value);
  } catch {
    return '<unreadable cross-compartment value>';
  }
}

export function installLogForwarder(): void {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(location.origin)) return;
  for (const level of ['log', 'info', 'warn', 'error'] as const) {
    try {
      const original = console[level].bind(console);
      Object.defineProperty(console, level, {
        value: (...args: unknown[]) => {
          let text: string;
          try {
            text = args.map(safeLogArg).join(' ');
          } catch {
            text = '<unreadable log args>';
          }
          E2E_LOG_BUFFER.push(`[${level}] ${text}`);
          if (E2E_LOG_BUFFER.length > E2E_LOG_BUFFER_CAP) E2E_LOG_BUFFER.shift();
          original(...args);
        },
        writable: true,
        configurable: true,
      });
    } catch { void 0; }
  }
}

function firstEnhancer(action: string): VideoEnhancer {
  const videos = getAllManagedVideos();
  const enhancer = videos.length > 0 ? getEnhancer(videos[0]!) : undefined;
  if (!enhancer) throw new Error(`no live enhancer for ${action}`);
  return enhancer;
}

export function injectE2EOverloadStats(enhancer: VideoEnhancer): number | null {
  if (typeof __ANIME4K_E2E__ === 'undefined' || !__ANIME4K_E2E__) return null;
  const target = enhancer as unknown as {
    handleStats(stats: RenderStats): void;
    effectiveAutoCap: number | null;
  };
  target.handleStats({
    fps: 24,
    renderMs: 60,
    droppedFrames: 0,
    warning: true,
    realesrgan: {
      readbackMs: 5, inferMs: 50, composeMs: 2, runnerPct: 100, gpuComposePct: 0, nativePct: 100,
      count: 12, enhancedFps: 10,
    },
    frameBudgetMs: 1000 / 24,
  });
  return target.effectiveAutoCap;
}

export function e2eLastRealesrganStats(enhancer: VideoEnhancer): RenderStats['realesrgan'] | undefined {
  if (typeof __ANIME4K_E2E__ === 'undefined' || !__ANIME4K_E2E__) return undefined;
  return (enhancer as unknown as { lastStats: RenderStats | null }).lastStats?.realesrgan;
}

export function installLocalE2ETestBridge(): void {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(location.origin)) return;
  const token = new URLSearchParams(location.search).get('token');
  if (!token) return;
  window.addEventListener('message', event => {
    const data = event.data as Record<string, unknown> | null;
    if (event.source !== window || !data || data.type !== E2E_BRIDGE_MESSAGE.COMMAND || data.token !== token
        || typeof data.id !== 'string') return;
    void (async () => {
      if (data.action === E2E_BRIDGE_ACTIONS.CONFIGURE) {
        if (data.forceNoAdapter === true && navigator.gpu) {
          const gpu = navigator.gpu as unknown as Record<string, unknown>;
          if (gpu.__aniwebscale_origRequestAdapter === undefined) {
            gpu.__aniwebscale_origRequestAdapter = navigator.gpu.requestAdapter.bind(navigator.gpu);
          }
          Object.defineProperty(navigator.gpu, 'requestAdapter', {
            configurable: true,
            value: async () => null,
          });
        } else if (data.forceNoAdapter !== true && navigator.gpu) {
          const gpu = navigator.gpu as unknown as Record<string, unknown>;
          const original = gpu.__aniwebscale_origRequestAdapter;
          if (typeof original === 'function') {
            Object.defineProperty(navigator.gpu, 'requestAdapter', {
              configurable: true,
              value: original,
            });
            delete gpu.__aniwebscale_origRequestAdapter;
          }
        }
        await chrome.storage.local.set({
          mode: 'A', quality: 'M', output: 'auto', backend: 'webgpu', statsEnabled: true,
          autoFullscreenEnabled: true, frameGenerationEnabled: false,
        });
        return;
      }
      if (data.action === E2E_BRIDGE_ACTIONS.CONFIGURE_REALESRGAN) {
        const storagePatch = {
          extensionEnabled: true, mode: 'REALESRGAN', quality: 'M', output: 'auto',
          backend: 'webgpu', statsEnabled: true, autoFullscreenEnabled: true,
          frameGenerationEnabled: false,
        };
        for (const knob of E2E_KNOBS) {
          if (!knob.bridge) continue;
          const patch = knobStorageFromBridge(knob, data[knob.bridge]);
          if (patch) Object.assign(storagePatch, patch);
        }
        await chrome.storage.local.set(storagePatch);
        return;
      }
      if (data.action === E2E_BRIDGE_ACTIONS.GET_LOGS) {
        return { logs: E2E_LOG_BUFFER.slice() };
      }
      if (data.action === E2E_BRIDGE_ACTIONS.FORCE_OVERLOAD) {
        return { effectiveCap: injectE2EOverloadStats(firstEnhancer('force-overload')) };
      }
      if (data.action === E2E_BRIDGE_ACTIONS.GET_STATS) {
        return { stats: e2eLastRealesrganStats(firstEnhancer('get-stats')) ?? null };
      }
      throw new Error('Unsupported local E2E command.');
    })().then(
      result => window.postMessage({ type: E2E_BRIDGE_MESSAGE.RESPONSE, token, id: data.id, ok: true, ...result }, location.origin),
      error => window.postMessage({
        type: E2E_BRIDGE_MESSAGE.RESPONSE, token, id: data.id, ok: false,
        message: error instanceof Error ? error.message : String(error),
      }, location.origin),
    );
  });
}
