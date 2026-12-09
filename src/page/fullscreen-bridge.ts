import { choosePlayerSurface } from '../shared/player-surface';
import { createTemporaryPlayerSurface, watchFullscreenExit } from '../shared/temporary-player-surface';

(() => {
  const marker = '__anime4kFullscreenBridgeInstalledV1';
  const protectedPlaybackAttribute = 'data-anime4k-protected-playback';
  const protectedPlaybackEvent = 'anime4k-protected-playback';
  const pageWindow = window as Window & { [marker]?: boolean };
  if (pageWindow[marker]) return;
  pageWindow[marker] = true;

  function markProtectedPlayback(): void {
    document.documentElement.setAttribute(protectedPlaybackAttribute, 'true');
    window.dispatchEvent(new CustomEvent(protectedPlaybackEvent));
  }

  document.addEventListener('encrypted', event => {
    const target = event.target;
    if (!(target instanceof HTMLMediaElement)) return;
    markProtectedPlayback();
  }, true);

  const setMediaKeysDescriptor = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'setMediaKeys');
  const nativeSetMediaKeys = setMediaKeysDescriptor?.value as
    | typeof HTMLMediaElement.prototype.setMediaKeys
    | undefined;
  if (typeof nativeSetMediaKeys === 'function') {
    HTMLMediaElement.prototype.setMediaKeys = function setAnime4KMediaKeys(
      mediaKeys: MediaKeys | null,
    ): Promise<void> {
      if (mediaKeys) markProtectedPlayback();
      return Reflect.apply(nativeSetMediaKeys, this, [mediaKeys]);
    };
  }

  const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'requestFullscreen');
  const original = descriptor?.value as typeof Element.prototype.requestFullscreen | undefined;
  if (!descriptor || typeof original !== 'function') return;
  const nativeRequestFullscreen = original;

  function requestAnime4KFullscreen(
    this: Element,
    options?: FullscreenOptions,
  ): Promise<void> {
    if (!(this instanceof HTMLVideoElement)
        || this.getAttribute('data-anime4k-auto-fullscreen') !== 'true') {
      const result: unknown = Reflect.apply(nativeRequestFullscreen, this, [options]);
      return result as Promise<void>;
    }
    const selected = choosePlayerSurface(this, null);
    const surface = selected === this ? createTemporaryPlayerSurface(this) : null;
    const target = surface?.root ?? selected;
    const watch = surface ? watchFullscreenExit(target, () => surface.restore()) : null;
    try {
      const requestValue: unknown = Reflect.apply(nativeRequestFullscreen, target, [options]);
      const request = requestValue as Promise<void>;
      return request.then(() => {
        watch?.confirmEntry();
      }, error => {
        watch?.stop();
        surface?.restore();
        throw error;
      });
    } catch (error) {
      watch?.stop();
      surface?.restore();
      throw error;
    }
  }

  Object.defineProperty(Element.prototype, 'requestFullscreen', {
    ...descriptor,
    value: requestAnime4KFullscreen,
  });
})();
