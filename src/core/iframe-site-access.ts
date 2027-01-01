import { log } from '../utils/logger';
import { getFullscreenElement } from '../shared/fullscreen-video';
import {
  parseSiteAccessIframeResponse,
  siteAccessIframeRequestMessage,
} from '../shared/runtime-messages';
import { getSettings } from '../utils/settings';

const PLAYER_IFRAME_MIN_WIDTH = 320;
const PLAYER_IFRAME_MIN_HEIGHT = 180;
const PLAYER_IFRAME_MIN_ASPECT = 1.4;
const PLAYER_IFRAME_MAX_ASPECT = 2.4;
const REPORT_DEDUPE_MS = 30_000;
const LATE_LAYOUT_RESCAN_MS = 1_000;
const LATE_LAYOUT_RESCAN_LIMIT = 5;
const IFRAME_WATCHED_ATTR = 'data-aniwebscale-iframes-watched';

let probeInstalled = false;
const reportedOrigins = new Map<string, number>();

function isIframeElement(element: Element | null): element is HTMLIFrameElement {
  if (!element || element.tagName !== 'IFRAME') return false;
  return typeof HTMLIFrameElement === 'undefined' || element instanceof HTMLIFrameElement;
}

export function iframeOriginForAccess(element: HTMLIFrameElement): string | null {
  const src = element.getAttribute('src') ?? element.src ?? '';
  if (!src) return null;
  try {
    const url = new URL(src, typeof location !== 'undefined' ? location.href : undefined);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.origin;
  } catch {
    return null;
  }
}

function ownOrigin(): string | null {
  if (typeof location === 'undefined' || !location.origin) return null;
  return location.origin;
}

export function looksLikeEmbeddedPlayer(element: HTMLIFrameElement): boolean {
  const origin = iframeOriginForAccess(element);
  if (!origin || origin === ownOrigin()) return false;
  const rect = element.getBoundingClientRect();
  if (rect.width < PLAYER_IFRAME_MIN_WIDTH || rect.height < PLAYER_IFRAME_MIN_HEIGHT) return false;
  const aspect = rect.width / Math.max(1, rect.height);
  if (aspect < PLAYER_IFRAME_MIN_ASPECT || aspect > PLAYER_IFRAME_MAX_ASPECT) return false;
  if (typeof getComputedStyle !== 'function') return true;
  const style = getComputedStyle(element);
  return style.display !== 'none' && style.visibility !== 'hidden';
}

function wasRecentlyReported(origin: string): boolean {
  const reportedAt = reportedOrigins.get(origin);
  return reportedAt !== undefined && Date.now() - reportedAt < REPORT_DEDUPE_MS;
}

function requestPlayerFrameAccess(origin: string): void {
  if (wasRecentlyReported(origin)) return;
  void getSettings()
    .then(settings => {
      if (settings.extensionEnabled === false) return null;
      const now = Date.now();
      for (const [reported, at] of reportedOrigins) {
        if (now - at >= REPORT_DEDUPE_MS) reportedOrigins.delete(reported);
      }
      if (wasRecentlyReported(origin)) return null;
      reportedOrigins.set(origin, now);
      return chrome.runtime.sendMessage(siteAccessIframeRequestMessage(origin));
    })
    .then(response => {
      if (!response) return;
      const parsed = parseSiteAccessIframeResponse(response);
      if (parsed.ok && parsed.outcome === 'prompting' && isIframeElement(getFullscreenElement())) {
        try {
          document.exitFullscreen()?.catch(error => { log.debug('[SiteAccess] exitFullscreen failed', error); });
        } catch (error) { log.debug('[SiteAccess] exitFullscreen failed', error); }
      }
    })
    .catch(error => { log.debug('[SiteAccess] Iframe access probe failed', error); });
}

function installEmbeddedPlayerObserver(): void {
  if (typeof MutationObserver === 'undefined'
      || typeof document.querySelectorAll !== 'function'
      || !document.documentElement) return;

  let rescanTimer: ReturnType<typeof setTimeout> | undefined;
  let scheduledScan: ReturnType<typeof setTimeout> | undefined;
  let rescansLeft = LATE_LAYOUT_RESCAN_LIMIT;

  const scan = (): void => {
    let awaitingLayout = false;
    document.querySelectorAll('iframe').forEach(element => {
      if (!isIframeElement(element)) return;
      const origin = iframeOriginForAccess(element);
      if (!origin || origin === ownOrigin()) return;
      if (looksLikeEmbeddedPlayer(element)) {
        requestPlayerFrameAccess(origin);
        return;
      }
      const rect = element.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) awaitingLayout = true;
    });
    if (awaitingLayout && rescansLeft > 0) {
      rescansLeft -= 1;
      if (rescanTimer === undefined) {
        rescanTimer = setTimeout(() => {
          rescanTimer = undefined;
          scan();
        }, LATE_LAYOUT_RESCAN_MS);
      }
    }
  };

  const layoutObserver = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => scheduleScan());

  function watchIframes(): void {
    document.querySelectorAll('iframe').forEach(element => {
      if (typeof element.hasAttribute !== 'function' || element.hasAttribute(IFRAME_WATCHED_ATTR)) return;
      element.setAttribute(IFRAME_WATCHED_ATTR, '');
      layoutObserver?.observe(element);
      element.addEventListener('load', () => {
        rescansLeft = LATE_LAYOUT_RESCAN_LIMIT;
        scan();
      }, { once: true });
    });
  }

  const iframes = document.getElementsByTagName('iframe');

  const containsIframe = (node: Node): boolean => {
    for (const iframe of iframes) {
      if (node.contains(iframe)) return true;
    }
    return false;
  };

  const addedNodeContainsIframe = (node: Node): boolean => {
    if (node.nodeType !== 1) return typeof (node as ParentNode).querySelector === 'function'
      && Boolean((node as ParentNode).querySelector('iframe'));
    const element = node as Element;
    return isIframeElement(element) || Boolean(element.querySelector?.('iframe'));
  };

  const isRelevantMutation = (record: MutationRecord): boolean => {
    if (record.type === 'childList') {
      for (const node of record.addedNodes) {
        if (addedNodeContainsIframe(node)) return true;
      }
      return false;
    }
    if (record.type === 'attributes') {
      if (record.target.nodeType === 1 && isIframeElement(record.target as Element)) {
        return record.attributeName === 'src';
      }
      return layoutObserver === null && containsIframe(record.target);
    }
    return false;
  };

  const scheduleScan = (records?: MutationRecord[]): void => {
    if (records && (iframes.length === 0 || !records.some(isRelevantMutation))) return;
    rescansLeft = LATE_LAYOUT_RESCAN_LIMIT;
    if (scheduledScan !== undefined) return;
    scheduledScan = setTimeout(() => {
      scheduledScan = undefined;
      scan();
      watchIframes();
    }, 0);
  };

  const observer = new MutationObserver(records => {
    scheduleScan(records);
  });
  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: layoutObserver === null ? ['src', 'style', 'class'] : ['src'],
  });
  const hasIframe = typeof document.querySelector === 'function'
    ? document.querySelector('iframe') !== null
    : document.querySelectorAll('iframe').length > 0;
  if (hasIframe) scheduleScan();
}

export function installIframeSiteAccessProbe(): void {
  if (probeInstalled) return;
  if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
  probeInstalled = true;

  const onFullscreenChange = (): void => {
    const fullscreen = getFullscreenElement();
    if (!isIframeElement(fullscreen)) return;
    const origin = iframeOriginForAccess(fullscreen);
    if (!origin) return;
    requestPlayerFrameAccess(origin);
  };

  document.addEventListener('fullscreenchange', onFullscreenChange);
  document.addEventListener('webkitfullscreenchange', onFullscreenChange);
  installEmbeddedPlayerObserver();
}
