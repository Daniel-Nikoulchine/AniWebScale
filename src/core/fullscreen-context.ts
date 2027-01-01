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
  private candidateRevision = 0;
  private preferredCache: { revision: number; video: HTMLVideoElement | null } | null = null;
  private readonly notify = () => {
    for (const listener of [...this.listeners]) listener();
  };

  private readonly change = () => {
    this.elementCache = getAuthoritativeFullscreenElement();
    this.candidateRevision += 1;
    this.preferredCache = null;
    this.notify();
  };

  private readonly viewChange = () => {
    this.candidateRevision += 1;
    this.preferredCache = null;
    this.notify();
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
    this.candidateRevision += 1;
    this.preferredCache = null;
  }

  invalidatePreferred(): void {
    this.candidateRevision += 1;
    this.preferredCache = null;
  }

  preferredVideo(): HTMLVideoElement | null {
    if (this.preferredCache?.revision === this.candidateRevision) return this.preferredCache.video;
    const candidates = this.candidateSource?.() ?? [];
    const video = electFullscreenCandidate(candidates)?.video ?? null;
    this.preferredCache = { revision: this.candidateRevision, video };
    return video;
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
      if (typeof window !== 'undefined') {
        this.events.on(window, 'scroll', this.viewChange, { capture: true, passive: true });
        this.events.on(window, 'resize', this.viewChange, { passive: true });
      }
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
