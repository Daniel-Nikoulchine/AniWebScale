import type { RenderBackend } from '../types';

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
