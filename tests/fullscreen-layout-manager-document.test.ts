// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { choosePlayerSurface } from '../src/shared/player-surface';
import { FullscreenLayoutManager } from '../src/core/fullscreen-layout-manager';

let managers: FullscreenLayoutManager[] = [];

function createManager(video: HTMLVideoElement): FullscreenLayoutManager {
  const manager = new FullscreenLayoutManager(video);
  managers.push(manager);
  return manager;
}

afterEach(() => {
  for (const manager of managers) manager.exit();
  managers = [];
  document.body.innerHTML = '';
});

describe('document-wide fullscreen layout', () => {
  it.each(['documentElement', 'body'] as const)('keeps a compact player root for %s fullscreen', fullscreenRoot => {
    document.body.innerHTML = '<h1>Page heading</h1><div id="player"><video></video><button>Controls</button></div>';
    const video = document.querySelector('video')!;
    const player = document.getElementById('player')!;
    video.getBoundingClientRect = () => new DOMRect(0, 0, 320, 180);
    player.getBoundingClientRect = () => new DOMRect(0, 0, 320, 180);
    const manager = createManager(video);
    try {
      manager.enter(document[fullscreenRoot]);
      expect(player.getAttribute('data-anime4k-fullscreen-root')).toBe('true');
      expect(document[fullscreenRoot].hasAttribute('data-anime4k-fullscreen-root')).toBe(false);
      expect(player.querySelector('button')?.textContent).toBe('Controls');
      manager.exit();
      expect(player.hasAttribute('data-anime4k-fullscreen-root')).toBe(false);
    } finally {
      manager.exit();
    }
  });
});

it.each(['body', 'main'] as const)('isolates an unwrapped video from unrelated %s content and restores it', parentTag => {
  document.body.innerHTML = parentTag === 'body'
    ? '<h1>Page heading</h1><video></video><p>Other content</p>'
    : '<main><h1>Page heading</h1><video></video><p>Other content</p></main>';
  const video = document.querySelector('video')!;
  const parent = video.parentElement!;
  const originalChildren = Array.from(parent.childNodes);
  video.getBoundingClientRect = () => new DOMRect(0, 0, 320, 180);
  parent.getBoundingClientRect = () => new DOMRect(0, 0, 1280, 900);
  const manager = createManager(video);
  try {
    manager.enter(document.documentElement);
    const root = document.querySelector('[data-anime4k-fullscreen-root]')!;
    expect(root.contains(video)).toBe(true);
    expect(root.contains(document.querySelector('h1'))).toBe(false);
    expect(getComputedStyle(document.querySelector('h1')!).visibility).toBe('hidden');
    expect(getComputedStyle(video).visibility).toBe('visible');
    const canvas = document.createElement('canvas');
    video.before(canvas);
    expect(getComputedStyle(canvas).visibility).toBe('visible');
    canvas.remove();
    video.getBoundingClientRect = () => new DOMRect(0, 0, 1280, 900);
    expect(choosePlayerSurface(video, document.documentElement)).toBe(root);
    manager.exit();
    expect(Array.from(parent.childNodes)).toEqual(originalChildren);
    expect(document.querySelector('[data-anime4k-player-surface]')).toBeNull();
    expect(getComputedStyle(document.querySelector('h1')!).visibility).toBe('visible');
  } finally {
    manager.exit();
  }
});
