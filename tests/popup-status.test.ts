// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { derivePopupStatus } from '../src/ui/popup/popup-status';
import type { VideoDiagnostics } from '../src/shared/video-diagnostics';

const idle: VideoDiagnostics = {
  presentation: 'idle',
  inference: 'none',
  mode: 'A',
  quality: 'M',
  source: { width: 1920, height: 1080 },
  output: null,
  effectiveCap: null,
  fps: null,
  lastError: null,
};
const site = { host: 'video.test', access: 'own' as const };
const base = { enabled: true, processing: true, site, tab: { reachable: true, mainFrameReachable: true, videos: [idle] } };

describe('popup status', () => {
  it('reports the switch before anything else', () => {
    expect(derivePopupStatus({ ...base, enabled: false, site: null })).toMatchObject({ tone: 'off', title: 'Turned off', action: null });
  });

  it('asks for access only when the site lacks it', () => {
    expect(derivePopupStatus({ ...base, site: { ...site, access: 'none' }, tab: null })).toMatchObject({
      tone: 'warning', title: 'Not allowed on video.test yet', action: 'allow',
    });
    expect(derivePopupStatus({ ...base, site: { ...site, access: 'broad' } }).action).toBeNull();
  });

  it('keeps asking for a reload while the page still runs after access was removed', () => {
    const removed = { ...site, access: 'none' as const };
    expect(derivePopupStatus({ ...base, site: removed })).toMatchObject({ title: 'Access removed', action: 'reload' });
    expect(derivePopupStatus({ ...base, site: removed, tab: { reachable: true, mainFrameReachable: false, videos: [] } }).action).toBe('allow');
  });

  it('separates unsupported pages, a pending check and a page that needs a reload', () => {
    expect(derivePopupStatus({ ...base, site: null, tab: null }).title).toBe('Not available on this page');
    expect(derivePopupStatus({ ...base, tab: null }).title).toBe('Checking video.test...');
    expect(derivePopupStatus({ ...base, tab: { reachable: false, mainFrameReachable: false, videos: [] } })).toMatchObject({ tone: 'warning', action: 'reload' });
  });

  it('explains that enhancement starts in fullscreen', () => {
    expect(derivePopupStatus(base)).toMatchObject({ tone: 'ready', title: 'Ready on video.test' });
    expect(derivePopupStatus(base).detail).toContain('fullscreen');
    expect(derivePopupStatus({ ...base, tab: { reachable: true, mainFrameReachable: true, videos: [] } }).detail).toContain('No video found yet');
  });

  it('describes a running video even when another one failed', () => {
    const running: VideoDiagnostics = { ...idle, presentation: 'webgpu', output: { width: 3840, height: 2160 }, fps: 23.98 };
    expect(derivePopupStatus({ ...base, tab: { reachable: true, mainFrameReachable: true, videos: [{ ...idle, lastError: 'broken' }, running] } })).toMatchObject({
      tone: 'active', title: 'Running now: Balanced', detail: '1080p → 2160p · 24 FPS',
    });
    expect(derivePopupStatus({ ...base, tab: { reachable: true, mainFrameReachable: true, videos: [{ ...running, mode: 'BB', quality: 'UL', output: null, fps: null }] } })).toMatchObject({
      title: 'Running now: Anime4K B+B', detail: '1080p',
    });
  });

  it('shows the last error and the disabled mode', () => {
    expect(derivePopupStatus({ ...base, tab: { reachable: true, mainFrameReachable: true, videos: [{ ...idle, lastError: 'No adapter' }] } })).toMatchObject({ tone: 'error', detail: 'No adapter' });
    expect(derivePopupStatus({ ...base, processing: false })).toMatchObject({ tone: 'off', title: 'Enhancement is off' });
  });
});
