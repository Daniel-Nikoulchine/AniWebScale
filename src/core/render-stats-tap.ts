
import type { RenderStats } from '../types';

export function createRenderStatsTap(): {
  subscribe(listener: (stats: RenderStats) => void): () => void;
  emit(stats: RenderStats): void;
} {
  const listeners = new Set<(stats: RenderStats) => void>();
  return {
    subscribe(listener: (stats: RenderStats) => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    emit(stats: RenderStats): void {
      for (const listener of [...listeners]) {
        try {
          listener(stats);
        } catch (error) {
          console.warn('[AniWebScale] stats listener threw; continuing fan-out.', error);
        }
      }
    },
  };
}
