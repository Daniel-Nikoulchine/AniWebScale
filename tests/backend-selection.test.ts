import { describe, expect, it } from 'vitest';
import {
  allowsNativeFallback,
  hasProtectedPlaybackSignal,
  isKnownProtectedPlaybackHost,
  isWindowsPlatform,
  selectInitialBackend,
} from '../src/shared/backend-selection';
import {
  ENHANCEMENT_MODES,
  isProcessingEnabled,
} from '../src/shared/presets';

describe('backend selection', () => {
  it('uses WebGPU first for readable frames in Auto mode', () => {
    expect(selectInitialBackend({
      requested: 'auto',
      protectedPlayback: false,
      webgpuAvailable: true,
      nativeAvailable: true,
    })).toBe('webgpu');
  });

  it('uses native for protected or WebGPU-unavailable video only in Auto mode', () => {
    expect(selectInitialBackend({
      requested: 'auto',
      protectedPlayback: true,
      webgpuAvailable: true,
      nativeAvailable: true,
    })).toBe('native');
    expect(selectInitialBackend({
      requested: 'auto',
      protectedPlayback: false,
      webgpuAvailable: false,
      nativeAvailable: true,
    })).toBe('native');
  });

  it('never selects the Windows native renderer in Auto mode off Windows', () => {
    expect(selectInitialBackend({
      requested: 'auto',
      protectedPlayback: true,
      webgpuAvailable: true,
      nativeAvailable: false,
    })).toBe('webgpu');
    expect(selectInitialBackend({
      requested: 'auto',
      protectedPlayback: false,
      webgpuAvailable: false,
      nativeAvailable: false,
    })).toBe('unavailable');
    expect(allowsNativeFallback('auto', false)).toBe(false);
    expect(allowsNativeFallback('native', false)).toBe(false);
    expect(selectInitialBackend({
      requested: 'native',
      protectedPlayback: false,
      webgpuAvailable: true,
      nativeAvailable: false,
    })).toBe('webgpu');
    expect(selectInitialBackend({
      requested: 'native',
      protectedPlayback: true,
      webgpuAvailable: false,
      nativeAvailable: false,
    })).toBe('unavailable');
  });

  it('honors both forced backend choices', () => {
    expect(selectInitialBackend({
      requested: 'native',
      protectedPlayback: false,
      webgpuAvailable: true,
      nativeAvailable: true,
    })).toBe('native');
    expect(selectInitialBackend({
      requested: 'webgpu',
      protectedPlayback: true,
      webgpuAvailable: true,
      nativeAvailable: true,
    })).toBe('webgpu');
    expect(selectInitialBackend({
      requested: 'webgpu',
      protectedPlayback: false,
      webgpuAvailable: false,
      nativeAvailable: true,
    })).toBe('unavailable');
    expect(allowsNativeFallback('webgpu', true)).toBe(false);
    expect(allowsNativeFallback('auto', true)).toBe(true);
  });

  it('recognizes Windows platforms without matching macOS or Linux', () => {
    expect(isWindowsPlatform('Windows')).toBe(true);
    expect(isWindowsPlatform('Win32')).toBe(true);
    expect(isWindowsPlatform('Win64')).toBe(true);
    expect(isWindowsPlatform('Linux x86_64')).toBe(false);
    expect(isWindowsPlatform('macOS')).toBe(false);
    expect(isWindowsPlatform('Darwin')).toBe(false);
  });

  it('enables processing for active modes and for frame generation with mode OFF', () => {
    expect(isProcessingEnabled('OFF', false)).toBe(false);
    expect(isProcessingEnabled('OFF', true)).toBe(true);
    for (const mode of ENHANCEMENT_MODES.filter(mode => mode !== 'OFF')) {
      expect(isProcessingEnabled(mode, false), mode).toBe(true);
      expect(isProcessingEnabled(mode, true), mode).toBe(true);
    }
  });
});

describe('known protected playback hosts', () => {
  it('recognizes Crunchyroll and its subdomains without matching lookalikes', () => {
    expect(isKnownProtectedPlaybackHost('crunchyroll.com')).toBe(true);
    expect(isKnownProtectedPlaybackHost('www.crunchyroll.com')).toBe(true);
    expect(isKnownProtectedPlaybackHost('WWW.CRUNCHYROLL.COM.')).toBe(true);
    expect(isKnownProtectedPlaybackHost('crunchyroll.com.example.org')).toBe(false);
    expect(isKnownProtectedPlaybackHost('example.org')).toBe(false);
  });

  it('uses a page-level DRM signal on every website instead of relying on a hostname list', () => {
    expect(hasProtectedPlaybackSignal({
      encryptedDetected: false,
      hasMediaKeys: false,
      pageProtectedPlaybackDetected: true,
      hostname: 'video.example.org',
    })).toBe(true);
    expect(hasProtectedPlaybackSignal({
      encryptedDetected: false,
      hasMediaKeys: false,
      pageProtectedPlaybackDetected: false,
      hostname: 'video.example.org',
    })).toBe(false);
  });
});
