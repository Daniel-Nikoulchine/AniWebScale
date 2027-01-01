import { ANIME4K_APPLIED_ATTR, ANIME4K_FULLSCREEN_DOCUMENT_ATTR } from '../constants';

let fullscreenSeen = false;
let fullscreenExitAt = 0;

export const FULLSCREEN_EXIT_GRACE_MS = 1500;

let fullscreenChangeListenerInstalled = false;
function ensureFullscreenChangeListener(): void {
  if (fullscreenChangeListenerInstalled) return;
  if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
  fullscreenChangeListenerInstalled = true;
  document.addEventListener('fullscreenchange', () => {
    const fullscreen = getFullscreenElement();
    if (fullscreen) {
      fullscreenSeen = true;
      fullscreenExitAt = 0;
    } else if (fullscreenSeen && fullscreenExitAt === 0) {
      fullscreenExitAt = Date.now();
    }
  });
}

export function isWithinFullscreenExitGrace(): boolean {
  return fullscreenSeen
    && fullscreenExitAt > 0
    && Date.now() - fullscreenExitAt < FULLSCREEN_EXIT_GRACE_MS;
}

export function fullscreenContainsVideo(fullscreen: Element | null, video: HTMLVideoElement): boolean {
  if (!fullscreen) return false;
  let current: Node | null = video;
  while (current) {
    if (current === fullscreen) return true;
    if (current.parentNode) {
      current = current.parentNode;
      continue;
    }
    const root = current.getRootNode();
    current = typeof ShadowRoot !== 'undefined' && root instanceof ShadowRoot ? root.host : null;
  }
  return false;
}

type FullscreenDocument = Document & {
  webkitFullscreenElement?: Element | null;
};

interface ViewportMetrics {
  width: number;
  height: number;
}

interface ScreenMetrics {
  width: number;
  height: number;
  availWidth: number;
  availHeight: number;
}

interface ElementRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export function getFullscreenElement(target: Document = document): Element | null {
  const fullscreenDocument = target as FullscreenDocument;
  return fullscreenDocument.fullscreenElement ?? fullscreenDocument.webkitFullscreenElement ?? null;
}

let cachedTop: unknown = null;
let cachedTopGuest = false;
let cachedTopValid = false;

function isEmbeddedGuestFrame(): boolean {
  if (typeof window === 'undefined') return false;
  const top = window.top;
  if (cachedTopValid && cachedTop === top) return cachedTopGuest;
  cachedTop = top;
  cachedTopValid = true;
  cachedTopGuest = false;
  if (top !== undefined && top !== window) {
    try {
      const topDocument = (top as Window).document;
      cachedTopGuest = topDocument !== undefined && topDocument !== document;
    } catch {
      cachedTopGuest = true;
    }
  }
  return cachedTopGuest;
}

export function getAuthoritativeFullscreenElement(): Element | null {
  if (typeof window === 'undefined' || window.top === window || !window.top) return getFullscreenElement();
  try {
    return getFullscreenElement(window.top.document);
  } catch {
    return getFullscreenElement();
  }
}

export function viewportOccupiesScreen(viewport: ViewportMetrics, display: ScreenMetrics): boolean {
  const displayWidth = Math.max(display.width, display.availWidth);
  const displayHeight = Math.max(display.height, display.availHeight);
  if (displayWidth <= 0 || displayHeight <= 0) return false;
  return viewport.width >= displayWidth * 0.95
    && viewport.height >= displayHeight * 0.95;
}

export function videoFillsOwnViewport(video: HTMLVideoElement): boolean {
  if (!video.isConnected) return false;
  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;
  if (!(viewportWidth > 0) || !(viewportHeight > 0)) return false;
  const rect = video.getBoundingClientRect();
  const fillsViewport = rect.width >= viewportWidth * 0.88
    && rect.height >= viewportHeight * 0.88
    && rect.left <= viewportWidth * 0.08
    && rect.top <= viewportHeight * 0.08
    && rect.right >= viewportWidth * 0.92
    && rect.bottom >= viewportHeight * 0.92;
  if (!fillsViewport) return false;
  if (typeof getComputedStyle !== 'function') return true;
  const style = getComputedStyle(video);
  if (style.display === 'none' || style.visibility === 'hidden') return false;
  if (video.getAttribute(ANIME4K_APPLIED_ATTR) === 'true') return true;
  return Number.parseFloat(style.opacity || '1') > 0;
}

export function rectOccupiesViewport(rect: ElementRect, viewport: ViewportMetrics): boolean {
  if (viewport.width <= 0 || viewport.height <= 0) return false;
  const horizontalInset = viewport.width * 0.05;
  const verticalInset = viewport.height * 0.05;
  return rect.width >= viewport.width * 0.9
    && rect.height >= viewport.height * 0.9
    && rect.left <= horizontalInset
    && rect.top <= verticalInset
    && rect.right >= viewport.width - horizontalInset
    && rect.bottom >= viewport.height - verticalInset;
}

function isVisibleVideo(video: HTMLVideoElement, ignoreOpacityVeto = false): boolean {
  if (!video.isConnected) return false;
  const rect = video.getBoundingClientRect();
  const style = getComputedStyle(video);
  return rect.width >= 240
    && rect.height >= 135
    && style.display !== 'none'
    && style.visibility !== 'hidden'
    && (ignoreOpacityVeto || Number.parseFloat(style.opacity || '1') > 0);
}

export function isFullscreenVideoEligible(
  fullscreen: Element | null,
  video: HTMLVideoElement,
): boolean {
  if (!fullscreenContainsVideo(fullscreen, video)) return false;
  return isVisibleVideo(video, video.getAttribute(ANIME4K_APPLIED_ATTR) === 'true');
}

export function isVideoInFullscreenContext(
  video: HTMLVideoElement,
  allowGeometryFallback = window.top !== window,
): boolean {
  ensureFullscreenChangeListener();
  const fullscreen = getAuthoritativeFullscreenElement();
  if (fullscreen) {
    fullscreenSeen = true;
    fullscreenExitAt = 0;
  }
  if (isFullscreenVideoEligible(fullscreen, video)) return true;
  if (!fullscreen) {
    if (fullscreenSeen && fullscreenExitAt === 0) fullscreenExitAt = Date.now();
    if (isWithinFullscreenExitGrace()) return false;
  }
  const ownLayoutActive = document.documentElement?.hasAttribute(ANIME4K_FULLSCREEN_DOCUMENT_ATTR) ?? false;
  if (!allowGeometryFallback && ownLayoutActive) return false;
  if (!video.isConnected) return false;
  const isGuest = isEmbeddedGuestFrame();
  if (!isGuest) {
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    const display = {
      width: screen.width,
      height: screen.height,
      availWidth: screen.availWidth,
      availHeight: screen.availHeight,
    };
    if (!viewportOccupiesScreen(viewport, display)) return false;
    if (!isVisibleVideo(video, video.getAttribute(ANIME4K_APPLIED_ATTR) === 'true')) return false;
    return rectOccupiesViewport(video.getBoundingClientRect(), viewport);
  }
  if (!isVisibleVideo(video, video.getAttribute(ANIME4K_APPLIED_ATTR) === 'true')) return false;
  if (videoFillsOwnViewport(video)) return true;
  let topLevel: { viewport: ViewportMetrics; display: ScreenMetrics } | null = null;
  try {
    const top = window.top;
    if (top && top !== window) {
      const root = top.document?.documentElement;
      if (root) {
        topLevel = {
          viewport: {
            width: root.clientWidth,
            height: root.clientHeight,
          },
          display: {
            width: top.screen.width,
            height: top.screen.height,
            availWidth: top.screen.availWidth,
            availHeight: top.screen.availHeight,
          },
        };
      }
    }
  } catch { void 0; }
  const viewport = topLevel?.viewport
    ?? { width: window.innerWidth, height: window.innerHeight };
  const display = topLevel?.display
    ?? {
      width: screen.width,
      height: screen.height,
      availWidth: screen.availWidth,
      availHeight: screen.availHeight,
    };
  return viewportOccupiesScreen(viewport, display)
    && rectOccupiesViewport(video.getBoundingClientRect(), viewport);
}
