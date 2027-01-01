import { vi } from 'vitest';

interface RectSpec {
  x?: number;
  y?: number;
  width: number;
  height: number;
}

export function stubRect(element: Element, rect: RectSpec): void {
  element.getBoundingClientRect = () => new DOMRect(rect.x ?? 0, rect.y ?? 0, rect.width, rect.height);
}

export function makeVideo(rect: RectSpec = { width: 640, height: 360 }): HTMLVideoElement {
  const video = document.createElement('video');
  stubRect(video, rect);
  return video;
}

export function setMedia(video: HTMLVideoElement, values: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(values)) {
    Object.defineProperty(video, key, { value, configurable: true, writable: true });
  }
}

export function defineDocumentValue(key: string, value: unknown): void {
  Object.defineProperty(document, key, { value, configurable: true, writable: true });
}

export function resetDocument(): void {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
  document.title = '';
  document.documentElement.removeAttribute('data-anime4k-native-document');
  document.getElementById('anime4k-native-isolation-style')?.remove();
  document.querySelectorAll('#anime4k-native-notice').forEach(element => element.remove());
  Reflect.deleteProperty(document, 'fullscreenElement');
  Reflect.deleteProperty(document, 'elementFromPoint');
  Reflect.deleteProperty(document, 'exitFullscreen');
  Reflect.deleteProperty(window, 'devicePixelRatio');
}
