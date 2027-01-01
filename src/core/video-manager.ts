import type { Anime4KWebExtSettings } from '../types';
import { getSettings } from '../utils/settings';
import { VideoEnhancer } from './video-enhancer';
import { fullscreenContext } from './fullscreen-context';
import { ANIME4K_APPLIED_ATTR } from '../constants';
import { visitVideosDeep } from './dom-tree-walker';
import { debug, log } from '../utils/logger';

const mediaEventsToWatch = ['loadedmetadata', 'play', 'playing', 'canplay'] as const;
const FREQUENT_SCAN_MS = 1500;
const FREQUENT_SCAN_COUNT = 8;
const SETTLED_SCAN_MS = 6000;

function isVideoElement(element: EventTarget | Element | null): element is HTMLVideoElement {
  return typeof HTMLVideoElement !== 'undefined' && element instanceof HTMLVideoElement;
}

class VideoDiscovery {
  private readonly observedRoots = new Map<Document | ShadowRoot, MutationObserver>();
  private initialized = false;
  private initializationRevision = 0;
  private initializationPromise: Promise<void> | null = null;
  private lateScanTimer: number | undefined;
  private frequentScansLeft = 0;

  private readonly handleMediaEvent = (event: Event): void => {
    if (isVideoElement(event.target)) {
      this.processVideoElement(event.target, `media-event:${event.type}`);
    }
  };

  private readonly scanForLatePlayer = (): void => {
    if (!this.initialized) return;
    this.scanTree(document, 'late-player-scan');
    const delay = this.frequentScansLeft > 0 ? FREQUENT_SCAN_MS : SETTLED_SCAN_MS;
    this.frequentScansLeft = Math.max(0, this.frequentScansLeft - 1);
    this.lateScanTimer = window.setTimeout(this.scanForLatePlayer, delay);
  };

  private readonly handlePageHide = (event: PageTransitionEvent): void => {
    if (event.persisted) return;
    window.removeEventListener('pagehide', this.handlePageHide);
    this.handlePageUnload();
  };

  private processVideoElement(video: HTMLVideoElement, source: string): void {
    if (hasEnhancer(video) || !video.isConnected) return;

    if (adoptStashedEnhancer(video)) return;

    try {
      associateEnhancer(video, VideoEnhancer.create(video));
    } catch (error) {
      log.error(`[Anime4K] Failed to manage a video discovered by ${source}.`, error);
    }
  }

  private removeRootObservation(root: Document | ShadowRoot): void {
    const observer = this.observedRoots.get(root);
    if (!observer) return;
    observer.disconnect();
    for (const eventName of mediaEventsToWatch) {
      root.removeEventListener(eventName, this.handleMediaEvent, { capture: true });
    }
    this.observedRoots.delete(root);
  }

  private cleanupElementTree(element: Element, allowStash: boolean): void {
    visitVideosDeep(element, {
      onVideo: video => retireVideoEnhancer(video, allowStash),
      onShadowRoot: root => this.removeRootObservation(root),
    });
  }

  private scanTree(root: ParentNode, source: string): void {
    visitVideosDeep(root, {
      onVideo: video => this.processVideoElement(video, source),
      onShadowRoot: shadowRoot => this.observeRoot(shadowRoot, `${source}:shadow-root`),
    });
  }

  private scanAddedNodes(mutations: MutationRecord[]): void {
    const added = new Set<Node>();
    for (const mutation of mutations) mutation.addedNodes.forEach(node => added.add(node));
    for (const node of added) {
      const scannedWithParent = node.parentNode !== null && added.has(node.parentNode);
      if (node instanceof Element && !scannedWithParent) this.scanTree(node, 'mutation');
    }
  }

  private observeRoot(root: Document | ShadowRoot, source: string): MutationObserver {
    const existing = this.observedRoots.get(root);
    if (existing) return existing;

    for (const eventName of mediaEventsToWatch) {
      root.addEventListener(eventName, this.handleMediaEvent, { capture: true, passive: true });
    }

    const observer = new MutationObserver(mutations => {
      for (const mutation of mutations) {
        mutation.removedNodes.forEach(node => {
          if (node instanceof Element && !node.isConnected) this.cleanupElementTree(node, true);
        });
      }
      this.scanAddedNodes(mutations);
    });
    observer.observe(root, { childList: true, subtree: true });
    this.observedRoots.set(root, observer);
    this.scanTree(root, source);
    return observer;
  }

  private handlePageUnload(): void {
    this.initializationRevision += 1;
    this.initializationPromise = null;
    if (this.lateScanTimer !== undefined) {
      window.clearTimeout(this.lateScanTimer);
      this.lateScanTimer = undefined;
    }
    for (const root of Array.from(this.observedRoots.keys())) this.removeRootObservation(root);
    destroyAllManagedEnhancers();
    this.initialized = false;
  }

  async initialize(): Promise<void> {
    if (this.initialized || this.initializationPromise) {
      return this.initializationPromise ?? Promise.resolve();
    }

    if (this.lateScanTimer !== undefined) {
      window.clearTimeout(this.lateScanTimer);
      this.lateScanTimer = undefined;
    }

    const revision = this.initializationRevision;
    const operation = (async () => {
      const settings = await getSettings();
      if (revision !== this.initializationRevision || !settings.extensionEnabled || this.initialized) return;
      this.initialized = true;
      this.observeRoot(document, 'initial-scan');
      this.frequentScansLeft = FREQUENT_SCAN_COUNT;
      this.lateScanTimer = window.setTimeout(this.scanForLatePlayer, 250);
      window.addEventListener('pagehide', this.handlePageHide);
    })().catch(error => {
      if (revision === this.initializationRevision && !this.initialized) {
        this.lateScanTimer = window.setTimeout(() => {
          this.lateScanTimer = undefined;
          if (revision === this.initializationRevision) void initializeOnPage();
        }, 1500);
      }
      throw error;
    });
    this.initializationPromise = operation;
    void operation.finally(() => {
      if (this.initializationPromise === operation) this.initializationPromise = null;
    }).catch(error => { log.debug('Page initialization cleanup failed', error); });
    return operation;
  }

  deinitialize(): void {
    window.removeEventListener('pagehide', this.handlePageHide);
    this.handlePageUnload();
  }

  isInitialized(): boolean {
    return this.initialized;
  }
}

const discovery = new VideoDiscovery();

export function initializeOnPage(): Promise<void> {
  return discovery.initialize().catch((error: unknown) => {
    log.info('[AniWebScale] Page initialization failed.', error);
  });
}

type SettingsReapplyResult = { status: 'SUCCESS' | 'NO_ACTION' | 'ERROR'; message: string };

let lastAppliedSettingsKey: string | null = null;

export async function reapplySettings(): Promise<SettingsReapplyResult> {
  const newSettings: Anime4KWebExtSettings = await getSettings();
  if (!newSettings.extensionEnabled) {
    lastAppliedSettingsKey = null;
    const managedCount = getAllManagedVideos().length;
    discovery.deinitialize();
    return managedCount > 0
      ? { status: 'SUCCESS', message: `Disabled Anime4K on ${managedCount} managed video(s).` }
      : { status: 'NO_ACTION', message: 'AniWebScale is disabled.' };
  }

  if (!discovery.isInitialized()) {
    lastAppliedSettingsKey = null;
    await discovery.initialize();
    return { status: 'SUCCESS', message: 'Anime4K is enabled.' };
  }

  const settingsKey = JSON.stringify(newSettings);
  if (settingsKey === lastAppliedSettingsKey) {
    return { status: 'SUCCESS', message: 'Anime4K settings already applied.' };
  }

  const enhancers = getAllManagedVideos()
    .map(video => getEnhancer(video))
    .filter((enhancer): enhancer is VideoEnhancer => enhancer !== undefined);
  const results = await Promise.allSettled(enhancers.map(enhancer => enhancer.updateSettings(newSettings)));
  let updatedCount = 0;
  let updateError: Error | null = null;

  for (const result of results) {
    if (result.status === 'fulfilled') {
      updatedCount += 1;
    } else {
      log.error('[Anime4K] Failed to apply updated settings.', result.reason);
      updateError = result.reason instanceof Error ? result.reason : new Error(String(result.reason));
    }
  }

  if (updateError) {
    lastAppliedSettingsKey = null;
    return { status: 'ERROR', message: updateError.message };
  }
  lastAppliedSettingsKey = settingsKey;
  if (updatedCount > 0) {
    return { status: 'SUCCESS', message: `Updated ${updatedCount} video(s).` };
  }
  return { status: 'SUCCESS', message: 'Anime4K is enabled.' };
}

const enhancerMap = new Map<HTMLVideoElement, VideoEnhancer>();

export function associateEnhancer(video: HTMLVideoElement, enhancer: VideoEnhancer): void {
  enhancerMap.set(video, enhancer);
}

export function getEnhancer(video: HTMLVideoElement): VideoEnhancer | undefined {
  return enhancerMap.get(video);
}

export function hasEnhancer(video: HTMLVideoElement): boolean {
  return enhancerMap.has(video);
}

export function dissociateEnhancer(video: HTMLVideoElement): void {
  enhancerMap.delete(video);
}

export function getAllManagedVideos(): HTMLVideoElement[] {
  return Array.from(enhancerMap.keys());
}

export function getManagedEnhancers(): VideoEnhancer[] {
  const enhancers = new Set<VideoEnhancer>();
  for (const enhancer of enhancerMap.values()) {
    if (!enhancer.isDestroyed && enhancer.getVideoElement().isConnected) {
      enhancers.add(enhancer);
    }
  }
  return Array.from(enhancers);
}

fullscreenContext.setCandidateSource(() =>
  getManagedEnhancers().map(enhancer => ({
    video: enhancer.getVideoElement(),
    videoId: enhancer.getVideoId(),
  })),
);

interface StashedEnhancer {
  enhancer: VideoEnhancer;
  mediaKey: string;
  cleanupTimer: number;
}

const stash: StashedEnhancer[] = [];
const STASH_TTL = 2000;

function getMediaKey(video: HTMLVideoElement): string | null {
  const source = video.currentSrc || video.src;
  return source ? `url:${source}` : null;
}

export function stashEnhancer(enhancer: VideoEnhancer): boolean {
  const video = enhancer.getVideoElement();
  const mediaKey = getMediaKey(video);
  if (!mediaKey) return false;

  debug(`Stashing active enhancer for ${mediaKey}.`);
  enhancer.detach();

  const item: StashedEnhancer = {
    enhancer,
    mediaKey,
    cleanupTimer: 0,
  };
  item.cleanupTimer = window.setTimeout(() => {
    debug(`Stash for ${mediaKey} expired. Cleaning up.`);
    const index = stash.indexOf(item);
    if (index !== -1) {
      const [stashed] = stash.splice(index, 1);
      stashed?.enhancer.destroy();
    }
  }, STASH_TTL);

  stash.push(item);
  return true;
}

export function findAndUnstashEnhancer(video: HTMLVideoElement): VideoEnhancer | null {
  const mediaKey = getMediaKey(video);
  if (!mediaKey) return null;

  const index = stash.findIndex(item => item.mediaKey === mediaKey);
  if (index === -1) {
    return null;
  }

  const stashedItem = stash[index]!;
  debug(`Found stashed enhancer for ${mediaKey}. Re-attaching.`);
  clearTimeout(stashedItem.cleanupTimer);
  stash.splice(index, 1);

  return stashedItem.enhancer;
}

export function clearEnhancerStash(): void {
  for (const item of stash.splice(0)) {
    clearTimeout(item.cleanupTimer);
    item.enhancer.destroy();
  }
}

export function retireVideoEnhancer(video: HTMLVideoElement, allowStash = true): void {
  const enhancer = getEnhancer(video);
  if (!enhancer) return;

  const stashed = allowStash
    && video.hasAttribute(ANIME4K_APPLIED_ATTR)
    && stashEnhancer(enhancer);
  try {
    if (!stashed) enhancer.destroy();
  } finally {
    dissociateEnhancer(video);
  }
}

export function adoptStashedEnhancer(video: HTMLVideoElement): boolean {
  const enhancer = findAndUnstashEnhancer(video);
  if (!enhancer) return false;

  associateEnhancer(video, enhancer);
  void enhancer.reattach(video).then(() => {
    if (!video.isConnected) {
      dissociateEnhancer(video);
      enhancer.destroy();
    }
  }).catch(error => {
    log.error('[Anime4K] Failed to reattach a replaced video element.', error);
    dissociateEnhancer(video);
    enhancer.destroy();
  });
  return true;
}

export function destroyAllManagedEnhancers(): void {
  for (const video of Array.from(enhancerMap.keys())) {
    const enhancer = enhancerMap.get(video);
    enhancer?.destroy();
    enhancerMap.delete(video);
  }
  clearEnhancerStash();
}
