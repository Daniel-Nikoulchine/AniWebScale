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

export class FullscreenContext {
  private readonly listeners = new Set<() => void>();
  private installed = false;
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

  private installFullscreenChangeListeners(): void {
    document.addEventListener('fullscreenchange', this.change);
    document.addEventListener('webkitfullscreenchange', this.change);
    try {
      if (window.top && window.top !== window) {
        window.top.addEventListener('fullscreenchange', this.change);
        window.top.addEventListener('webkitfullscreenchange', this.change);
      }
    } catch (error) { log.debug('[FullscreenContext] Top-frame listener install failed', error); }
  }

  private uninstallFullscreenChangeListeners(): void {
    document.removeEventListener('fullscreenchange', this.change);
    document.removeEventListener('webkitfullscreenchange', this.change);
    try {
      if (window.top && window.top !== window) {
        window.top.removeEventListener('fullscreenchange', this.change);
        window.top.removeEventListener('webkitfullscreenchange', this.change);
      }
    } catch (error) { log.debug('[FullscreenContext] Top-frame listener uninstall failed', error); }
  }

  subscribe(listener: () => void): () => void {
    this.install();
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) {
        this.uninstallFullscreenChangeListeners();
        this.installed = false;
      }
    };
  }

  private install(): void {
    if (this.installed || typeof document?.addEventListener !== 'function') return;
    this.installed = true;
    this.elementCache = getAuthoritativeFullscreenElement();
    this.installFullscreenChangeListeners();
  }
}

export const fullscreenContext = new FullscreenContext();
