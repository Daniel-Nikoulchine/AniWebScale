import { VideoEnhancer } from './video-enhancer';
import { fullscreenContext } from './fullscreen-context';
import { ANIME4K_APPLIED_ATTR } from '../constants';
import { debug } from '../utils/debug-log';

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
      stashed.enhancer.destroy();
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

  const stashedItem = stash[index];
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
    console.error('[Anime4K] Failed to reattach a replaced video element.', error);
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
