import type { RenderBackend } from '../types';
import type { NativeFallbackReason } from './native-fallback-request';

export type SelectedBackend = 'webgpu' | 'native' | 'unavailable';

export function selectInitialBackend(options: {
  requested: RenderBackend;
  protectedPlayback: boolean;
  webgpuAvailable: boolean;
}): SelectedBackend {
  if (options.requested === 'native') return 'native';
  if (options.requested === 'webgpu') return options.webgpuAvailable ? 'webgpu' : 'unavailable';
  return options.protectedPlayback || !options.webgpuAvailable ? 'native' : 'webgpu';
}

export function allowsNativeFallback(requested: RenderBackend): boolean {
  return requested === 'auto' || requested === 'native';
}

export interface ProtectedPlaybackSignals {
  encryptedDetected: boolean;
  hasMediaKeys: boolean;
  pageProtectedPlaybackDetected: boolean;
  hostname: string;
}

export function hasProtectedPlaybackSignal(signals: ProtectedPlaybackSignals): boolean {
  return signals.encryptedDetected
    || signals.hasMediaKeys
    || signals.pageProtectedPlaybackDetected
    || isKnownProtectedPlaybackHost(signals.hostname);
}

export function isKnownProtectedPlaybackHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/\.$/, '');
  return normalized === 'crunchyroll.com' || normalized.endsWith('.crunchyroll.com');
}

export function assertBackendCompatibility(selectedBackend: SelectedBackend): void {
  if (selectedBackend !== 'unavailable') return;
  throw new Error('WebGPU is unavailable and Backend is forced to WebGPU. Select Auto or Native instead.');
}

export function classifyFallbackReason(error: unknown): NativeFallbackReason {
  let current: unknown = error;
  while (current instanceof Error) {
    if (current.name === 'SecurityError' || /cross-origin|tainted|protected content/i.test(current.message)) {
      return 'security-error';
    }
    if (/WebGPU|adapter|kernel is unavailable/i.test(current.message)) return 'webgpu-unavailable';
    current = (current as Error & { cause?: unknown }).cause;
  }
  return 'video-frame-import-failed';
}
