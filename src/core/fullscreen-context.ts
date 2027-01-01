import { EventScope } from '../shared/event-scope';
import { log } from '../utils/logger';
import {
  fullscreenContainsVideo,
  getAuthoritativeFullscreenElement,
  isVideoInFullscreenContext,
  isWithinFullscreenExitGrace,
  videoFillsOwnViewport,
} from '../shared/fullscreen-video';

export interface FullscreenCandidate {
  video: HTMLVideoElement;
  videoId: string;
}

export function electFullscreenCandidate(
  candidates: readonly FullscreenCandidate[],
): FullscreenCandidate | null {
  let winner: FullscreenCandidate | null = null;
  let winnerArea = 0;
  for (const candidate of candidates) {
    if (!candidate.video.isConnected) continue;
    if (!isVideoInFullscreenContext(candidate.video)
        && !videoFillsOwnViewport(candidate.video)) continue;
    const rect = candidate.video.getBoundingClientRect();
    const area = rect.width * rect.height;
    if (!(area > 0)) continue;
    if (!winner || area > winnerArea
        || (area === winnerArea && candidate.videoId < winner.videoId)) {
      winner = candidate;
      winnerArea = area;
    }
  }
  return winner;
}

class FullscreenContext {
  private readonly listeners = new Set<() => void>();
  private readonly events = new EventScope();
  private elementCache: Element | null | undefined = undefined;
  private candidateSource: (() => readonly FullscreenCandidate[]) | null = null;
  private readonly change = () => {
    this.elementCache = getAuthoritativeFullscreenElement();
    for (const listener of [...this.listeners]) listener();
  };

  get element(): Element | null {
    if (this.elementCache === undefined
        || (this.elementCache !== null && !this.elementCache.isConnected)) {
      this.elementCache = getAuthoritativeFullscreenElement();
    }
    return this.elementCache;
  }

  setCandidateSource(source: () => readonly FullscreenCandidate[]): void {
    this.candidateSource = source;
  }

  preferredVideo(): HTMLVideoElement | null {
    const candidates = this.candidateSource?.() ?? [];
    return electFullscreenCandidate(candidates)?.video ?? null;
  }

  hasContext(video: HTMLVideoElement): boolean {
    return isVideoInFullscreenContext(video);
  }

  hasPlayerSignal(video: HTMLVideoElement): boolean {
    const fullscreen = this.element;
    if (fullscreenContainsVideo(fullscreen, video)) return true;
    if (isWithinFullscreenExitGrace()) return false;
    return videoFillsOwnViewport(video);
  }

  subscribe(listener: () => void): () => void {
    if (this.listeners.size === 0 && typeof document?.addEventListener === 'function') {
      this.elementCache = getAuthoritativeFullscreenElement();
      this.listen(document);
      try {
        if (window.top && window.top !== window) this.listen(window.top);
      } catch (error) { log.debug('[FullscreenContext] Top-frame listener install failed', error); }
    }
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) {
        try { this.events.dispose(); }
        catch (error) { log.debug('[FullscreenContext] Listener removal failed', error); }
      }
    };
  }

  private listen(target: EventTarget): void {
    this.events.on(target, 'fullscreenchange', this.change);
    this.events.on(target, 'webkitfullscreenchange', this.change);
  }
}

export const fullscreenContext = new FullscreenContext();
