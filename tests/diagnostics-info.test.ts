import { describe, expect, it } from 'vitest';
import { buildDiagnosticsText } from '../src/ui/options/diagnostics-info';
import { DEFAULT_SETTINGS } from '../src/utils/settings';

describe('buildDiagnosticsText', () => {
  it('renders one line per capability, starting with the extension identity', () => {
    const text = buildDiagnosticsText({
      version: '1.0.5',
      platform: 'Win32',
      userAgent: 'Mozilla/5.0 (test)',
      webgpu: 'available',
      native: 'windows-only',
      theme: 'dark',
    });
    expect(text).toBe(
      'AniWebScale 1.0.5\n'
      + 'Platform: Win32\n'
      + 'User agent: Mozilla/5.0 (test)\n'
      + 'WebGPU: available\n'
      + 'Native renderer: windows-only\n'
      + 'Theme: dark',
    );
  });

  it('labels unavailable capabilities as such', () => {
    const text = buildDiagnosticsText({
      version: '1.0.5',
      platform: 'Linux x86_64',
      userAgent: 'Mozilla/5.0 (test)',
      webgpu: 'unavailable',
      native: 'unavailable',
      theme: 'auto',
    });
    expect(text).toContain('WebGPU: unavailable');
    expect(text).toContain('Native renderer: unavailable');
    expect(text).toContain('Theme: auto');
  });

  it('includes the live inference path, effective cap, dimensions and last failure', () => {
    const text = buildDiagnosticsText({
      version: '1.0.14', platform: 'Linux', userAgent: 'test', webgpu: 'available',
      native: 'available', nativeKind: 'linux-vulkan', theme: 'auto',
      settings: { ...DEFAULT_SETTINGS, mode: 'REALESRGAN' }, site: 'https://anime.example',
      videos: [{ presentation: 'webgpu', inference: 'native-vulkan', mode: 'REALESRGAN', quality: 'M',
        source: { width: 640, height: 360 }, output: { width: 1920, height: 1080 },
        effectiveCap: 432, fps: 24, lastError: 'GPU device lost' }],
    });
    expect(text).toContain('Native host type: linux-vulkan');
    expect(text).toContain('Inference: native-vulkan');
    expect(text).toContain('Source: 640x360');
    expect(text).toContain('Output: 1920x1080');
    expect(text).toContain('Effective Real-ESRGAN cap: 432');
    expect(text).toContain('Last error: GPU device lost');
  });
});
