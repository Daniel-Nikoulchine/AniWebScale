import { vi } from 'vitest';
import { isVideoInFullscreenContext } from '../src/shared/fullscreen-video';

export function expireFullscreenApiTracking(): void {
  const fullscreen = { parentNode: null, getRootNode: () => null } as unknown as Element;
  const video = {
    parentNode: fullscreen,
    isConnected: false,
    getAttribute: () => null,
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }),
  } as unknown as HTMLVideoElement;
  const documentStub: {
    fullscreenElement: Element | null;
    webkitFullscreenElement: null;
    documentElement: { hasAttribute: (name: string) => boolean };
  } = {
    fullscreenElement: fullscreen,
    webkitFullscreenElement: null,
    documentElement: { hasAttribute: () => false },
  };
  const windowStub: Record<string, unknown> = {};
  windowStub.top = windowStub;
  vi.stubGlobal('window', windowStub);
  vi.stubGlobal('document', documentStub);
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  try {
    isVideoInFullscreenContext(video);
    documentStub.fullscreenElement = null;
    isVideoInFullscreenContext(video);
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
}
