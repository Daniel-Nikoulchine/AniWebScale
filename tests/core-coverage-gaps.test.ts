// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NativeInputBridge, NativeIsolationSession, showNotice } from '../src/core/native-isolation';
import { OverlayManager, runnerLabelForStats, showEnhancementNotification } from '../src/core/overlay-manager';
import { RealEsrganPipelineOutput } from '../src/core/realesrgan-pipeline-output';
import { RealEsrganBufferPool } from '../src/shared/realesrgan-buffer-pool';
import { __setPixelsModuleForTests } from '../src/shared/pixels-wasm';
import type { ContentRect } from '../src/shared/realesrgan-letterbox';
import type { TiledInferenceResult } from '../src/shared/realesrgan-tensor';

interface RectSpec {
  x?: number;
  y?: number;
  width: number;
  height: number;
}

const resizeObservers: FakeResizeObserver[] = [];
const createdManagers: OverlayManager[] = [];

class FakeResizeObserver {
  readonly observe = vi.fn();
  readonly disconnect = vi.fn();
  readonly unobserve = vi.fn();

  constructor(readonly callback: ResizeObserverCallback) {
    resizeObservers.push(this);
  }
}

function stubRect(element: Element, rect: RectSpec): void {
  element.getBoundingClientRect = () => new DOMRect(rect.x ?? 0, rect.y ?? 0, rect.width, rect.height);
}

function makeVideo(rect: RectSpec = { width: 640, height: 360 }): HTMLVideoElement {
  const video = document.createElement('video');
  stubRect(video, rect);
  return video;
}

function setMedia(video: HTMLVideoElement, values: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(values)) {
    Object.defineProperty(video, key, { value, configurable: true, writable: true });
  }
}

function defineDocumentValue(key: string, value: unknown): void {
  Object.defineProperty(document, key, { value, configurable: true, writable: true });
}

function trackOverlay(video: HTMLVideoElement): OverlayManager {
  const manager = OverlayManager.create(video);
  createdManagers.push(manager);
  return manager;
}

beforeEach(() => {
  resizeObservers.length = 0;
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
});

afterEach(() => {
  for (const manager of createdManagers.splice(0)) {
    manager.destroy();
  }
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
  document.title = '';
  document.documentElement.removeAttribute('data-anime4k-native-document');
  document.getElementById('anime4k-native-isolation-style')?.remove();
  document.querySelectorAll('#anime4k-native-notice').forEach(element => element.remove());
  Reflect.deleteProperty(document, 'fullscreenElement');
  Reflect.deleteProperty(document, 'elementFromPoint');
  Reflect.deleteProperty(document, 'exitFullscreen');
  Reflect.deleteProperty(window, 'devicePixelRatio');
});

describe('NativeIsolationSession video selection', () => {
  it('finds videos in the document and in shadow trees', () => {
    const lightVideo = makeVideo();
    document.body.appendChild(lightVideo);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const shadowVideo = makeVideo();
    host.attachShadow({ mode: 'open' }).appendChild(shadowVideo);

    const found = new NativeIsolationSession().findVideosDeep();

    expect(found).toHaveLength(2);
    expect(found).toContain(lightVideo);
    expect(found).toContain(shadowVideo);
  });

  it('selects the largest visible video and honors an exact video id', () => {
    const small = makeVideo({ width: 320, height: 180 });
    small.setAttribute('data-anime4k-video-id', 'small-video');
    const large = makeVideo({ width: 640, height: 360 });
    const transparent = makeVideo({ width: 900, height: 500 });
    transparent.style.opacity = '0';
    const hidden = makeVideo({ width: 1200, height: 675 });
    hidden.style.display = 'none';
    document.body.append(small, large, transparent, hidden);

    const session = new NativeIsolationSession();

    expect(session.selectVideo()).toBe(large);
    expect(session.selectVideo('small-video')).toBe(small);
    expect(session.selectVideo('missing-video')).toBe(large);
  });

  it('returns null when no visible video exists', () => {
    const hidden = makeVideo({ width: 640, height: 360 });
    hidden.style.visibility = 'hidden';
    document.body.appendChild(hidden);

    expect(new NativeIsolationSession().selectVideo()).toBeNull();
  });

  it('calculates the intrinsic capture stage from the intrinsic size', () => {
    Object.defineProperty(window, 'devicePixelRatio', { value: 2, configurable: true });
    const video = makeVideo({ width: 640, height: 360 });
    setMedia(video, { videoWidth: 1280, videoHeight: 720 });
    document.body.appendChild(video);

    expect(new NativeIsolationSession().intrinsicCaptureStage(video)).toEqual({
      left: 192,
      top: 204,
      width: 640,
      height: 360,
      sourceWidth: 1280,
      sourceHeight: 720,
      targetWidth: 2048,
      targetHeight: 1536,
    });
  });

  it('falls back to the rendered size times the pixel ratio without an intrinsic size', () => {
    Object.defineProperty(window, 'devicePixelRatio', { value: 2, configurable: true });
    const video = makeVideo({ width: 320, height: 180 });
    setMedia(video, { videoWidth: 0, videoHeight: 0 });
    document.body.appendChild(video);

    expect(new NativeIsolationSession().intrinsicCaptureStage(video)).toEqual({
      left: 352,
      top: 294,
      width: 320,
      height: 180,
      sourceWidth: 640,
      sourceHeight: 360,
      targetWidth: 2048,
      targetHeight: 1536,
    });
  });

  it('chooses the plausible player surface without fullscreen', () => {
    const outer = document.createElement('div');
    stubRect(outer, { width: 640, height: 360 });
    const middle = document.createElement('div');
    stubRect(middle, { width: 100, height: 100 });
    const video = makeVideo();
    middle.appendChild(video);
    outer.appendChild(middle);
    document.body.appendChild(outer);

    expect(new NativeIsolationSession().chooseCaptureRoot(video)).toBe(outer);
  });

  it('chooses the fullscreen element when it contains the video', () => {
    const fullscreen = document.createElement('div');
    stubRect(fullscreen, { width: 1024, height: 768 });
    const player = document.createElement('div');
    stubRect(player, { width: 640, height: 360 });
    const video = makeVideo();
    player.appendChild(video);
    fullscreen.appendChild(player);
    document.body.appendChild(fullscreen);
    defineDocumentValue('fullscreenElement', fullscreen);

    expect(new NativeIsolationSession().chooseCaptureRoot(video)).toBe(fullscreen);
  });
});

describe('NativeIsolationSession activation', () => {
  it('marks the document, root and video and restores the title on restore', () => {
    document.title = 'My Video';
    const root = document.createElement('div');
    const video = makeVideo();
    root.appendChild(video);
    document.body.appendChild(root);
    const session = new NativeIsolationSession();
    const onRestore = vi.fn();
    session.onRestore(onRestore);

    const state = session.activate('session-1', 'nonce-1', root, video);

    expect(session.active).toBe(state);
    expect(session.isolationSessionId).toBe('session-1');
    expect(session.activeVideo).toBe(video);
    expect(session.activeRoot).toBe(root);
    expect(session.directTitleSessionId).toBeNull();
    expect(document.documentElement.getAttribute('data-anime4k-native-document')).toBe('session-1');
    expect(root.getAttribute('data-anime4k-native-root')).toBe('session-1');
    expect(video.getAttribute('data-anime4k-native-video')).toBe('session-1');
    expect(document.title).toBe('[AniWebScale:nonce-1] My Video');
    const style = document.getElementById('anime4k-native-isolation-style');
    expect(style?.textContent).toContain('html[data-anime4k-native-document]');
    expect(style?.textContent).toContain('inset: 0 !important');
    expect(style?.textContent).toContain('width: 100vw !important');

    session.restore('other-session');
    expect(session.isolationSessionId).toBe('session-1');
    expect(document.title).toBe('[AniWebScale:nonce-1] My Video');
    expect(onRestore).not.toHaveBeenCalled();

    session.restore('session-1');

    expect(session.active).toBeNull();
    expect(session.activeVideo).toBeNull();
    expect(session.activeRoot).toBeNull();
    expect(session.isolationSessionId).toBeNull();
    expect(document.documentElement.hasAttribute('data-anime4k-native-document')).toBe(false);
    expect(root.hasAttribute('data-anime4k-native-root')).toBe(false);
    expect(video.hasAttribute('data-anime4k-native-video')).toBe(false);
    expect(document.getElementById('anime4k-native-isolation-style')).toBeNull();
    expect(document.title).toBe('My Video');
    expect(onRestore).toHaveBeenCalledOnce();
  });

  it('uses the capture stage geometry and updates root, video and nonce within one session', () => {
    document.title = 'Stage Video';
    const root1 = document.createElement('div');
    const video1 = makeVideo();
    root1.appendChild(video1);
    const root2 = document.createElement('div');
    const video2 = makeVideo();
    root2.appendChild(video2);
    document.body.append(root1, root2);
    const session = new NativeIsolationSession();

    session.activate('session-1', 'nonce-1', root1, video1, {
      left: 10, top: 20, width: 640, height: 360,
      sourceWidth: 1280, sourceHeight: 720, targetWidth: 1280, targetHeight: 720,
    });
    expect(document.getElementById('anime4k-native-isolation-style')?.textContent).toContain('left: 10px !important');

    session.activate('session-1', 'nonce-2', root2, video2, {
      left: 30, top: 40, width: 320, height: 180,
      sourceWidth: 640, sourceHeight: 360, targetWidth: 640, targetHeight: 360,
    });

    expect(session.activeRoot).toBe(root2);
    expect(session.activeVideo).toBe(video2);
    expect(root2.getAttribute('data-anime4k-native-root')).toBe('session-1');
    expect(video2.getAttribute('data-anime4k-native-video')).toBe('session-1');
    expect(document.getElementById('anime4k-native-isolation-style')?.textContent).toContain('left: 30px !important');
    expect(document.getElementById('anime4k-native-isolation-style')?.textContent).toContain('width: 320px !important');

    session.restore();
    expect(document.title).toBe('Stage Video');
  });

  it('restores the previous session when a different session activates', () => {
    document.title = 'Switch Video';
    const root1 = document.createElement('div');
    const video1 = makeVideo();
    root1.appendChild(video1);
    const root2 = document.createElement('div');
    const video2 = makeVideo();
    root2.appendChild(video2);
    document.body.append(root1, root2);
    const session = new NativeIsolationSession();
    const onRestore = vi.fn();
    session.onRestore(onRestore);
    session.activate('session-1', 'nonce-1', root1, video1);

    const state = session.activate('session-2', 'nonce-2', root2, video2);

    expect(onRestore).toHaveBeenCalledOnce();
    expect(state.sessionId).toBe('session-2');
    expect(state.originalTitle).toBe('Switch Video');
    expect(session.isolationSessionId).toBe('session-2');
    expect(document.title).toBe('[AniWebScale:nonce-2] Switch Video');
    session.restore();
  });

  it('styles shadow roots inline and restores their original style attributes', () => {
    document.title = 'Shadow Video';
    const host = document.createElement('div');
    document.body.appendChild(host);
    const shadow = host.attachShadow({ mode: 'open' });
    const root = document.createElement('div');
    root.setAttribute('style', 'color: red;');
    const video = makeVideo();
    video.setAttribute('style', 'border: 0;');
    root.appendChild(video);
    shadow.appendChild(root);
    const session = new NativeIsolationSession();

    session.activate('shadow-session', 'shadow-nonce', root, video);

    expect(host.getAttribute('data-anime4k-native-keep')).toBe('shadow-session');
    expect(root.style.getPropertyValue('position')).toBe('fixed');
    expect(root.style.getPropertyPriority('position')).toBe('important');
    expect(root.style.getPropertyValue('overflow')).toBe('hidden');
    expect(video.style.getPropertyValue('width')).toBe('100%');
    expect(video.style.getPropertyPriority('width')).toBe('important');
    expect(session.findVideosDeep()).toContain(video);

    session.restore('shadow-session');

    expect(root.getAttribute('style')).toBe('color: red;');
    expect(video.getAttribute('style')).toBe('border: 0;');
    expect(host.hasAttribute('data-anime4k-native-keep')).toBe(false);
    expect(document.title).toBe('Shadow Video');
  });

  it('reattaches isolation to a replacement video with the matching id', () => {
    document.title = 'Reattach Video';
    const root1 = document.createElement('div');
    const video1 = makeVideo();
    video1.setAttribute('data-anime4k-video-id', 'video-1');
    root1.appendChild(video1);
    document.body.appendChild(root1);
    const session = new NativeIsolationSession();
    session.activate('session-1', 'nonce-1', root1, video1);

    const root2 = document.createElement('div');
    stubRect(root2, { width: 640, height: 360 });
    const video2 = makeVideo();
    root2.appendChild(video2);
    document.body.appendChild(root2);
    const video3 = makeVideo();
    document.body.appendChild(video3);

    session.reattachVideo('other-video', video3);
    expect(session.activeVideo).toBe(video1);

    session.reattachVideo('video-1', video2);

    expect(session.activeVideo).toBe(video2);
    expect(session.activeRoot).toBe(root2);
    expect(root2.getAttribute('data-anime4k-native-root')).toBe('session-1');
    expect(video2.getAttribute('data-anime4k-native-video')).toBe('session-1');
    expect(document.title).toBe('[AniWebScale:nonce-1] Reattach Video');
    session.restore();
  });
});

describe('NativeIsolationSession direct title', () => {
  it('applies and restores the direct nonce title for the matching session', () => {
    document.title = 'Original Title';
    const session = new NativeIsolationSession();

    expect(session.applyNonceTitle('direct-1', 'abc')).toEqual({ originalTitle: 'Original Title' });
    expect(session.directTitleSessionId).toBe('direct-1');
    expect(document.title).toBe('[AniWebScale:abc] Original Title');

    expect(session.applyNonceTitle('direct-1', 'def')).toEqual({ originalTitle: 'Original Title' });
    expect(session.directTitleSessionId).toBe('direct-1');

    session.restoreDirectTitle('other-session');
    expect(session.directTitleSessionId).toBe('direct-1');

    session.restoreDirectTitle('direct-1');
    expect(session.directTitleSessionId).toBeNull();
    expect(document.title).toBe('Original Title');
  });

  it('restores a marker title from a caller title when no direct state exists', () => {
    document.title = '[AniWebScale:xyz] Lost Title';
    const session = new NativeIsolationSession();

    session.restoreDirectTitle(undefined, 'Caller Title');

    expect(document.title).toBe('Caller Title');
    expect(session.directTitleSessionId).toBeNull();
  });

  it('restores a marker title on isolation restore when no isolation state exists', () => {
    document.title = '[AniWebScale:xyz] Lost Title';
    const session = new NativeIsolationSession();
    const onRestore = vi.fn();
    session.onRestore(onRestore);

    session.restore(undefined, 'Fallback Title');

    expect(document.title).toBe('Fallback Title');
    expect(onRestore).toHaveBeenCalledOnce();
  });
});

describe('showNotice', () => {
  it('replaces the previous notice and removes it after three seconds', () => {
    vi.useFakeTimers();
    showNotice('First notice', true);
    expect(document.getElementById('anime4k-native-notice')?.textContent).toBe('First notice');

    showNotice('Second notice');

    const notices = document.querySelectorAll('#anime4k-native-notice');
    expect(notices).toHaveLength(1);
    expect(notices[0]?.textContent).toBe('Second notice');
    expect((notices[0] as HTMLElement).style.background).toBe('rgba(20, 20, 24, 0.94)');

    vi.advanceTimersByTime(2999);
    expect(document.getElementById('anime4k-native-notice')).not.toBeNull();
    vi.advanceTimersByTime(1);
    expect(document.getElementById('anime4k-native-notice')).toBeNull();
  });

  it('keeps an error notice for eight seconds', () => {
    vi.useFakeTimers();
    showNotice('Error notice', true);

    expect((document.getElementById('anime4k-native-notice') as HTMLElement).style.background).toBe('rgb(155, 28, 28)');
    vi.advanceTimersByTime(7999);
    expect(document.getElementById('anime4k-native-notice')).not.toBeNull();
    vi.advanceTimersByTime(1);
    expect(document.getElementById('anime4k-native-notice')).toBeNull();
  });
});

function activatedBridge() {
  document.title = 'Bridge Video';
  const root = document.createElement('div');
  stubRect(root, { width: 640, height: 360 });
  const video = makeVideo();
  root.appendChild(video);
  document.body.appendChild(root);
  const session = new NativeIsolationSession();
  session.activate('bridge-session', 'bridge-nonce', root, video);
  return { root, session, video, bridge: new NativeInputBridge(session) };
}

describe('NativeInputBridge media commands', () => {
  it('plays and pauses through playPause, play and pause', async () => {
    const { video, bridge } = activatedBridge();
    setMedia(video, { paused: true, duration: 120, currentTime: 50, volume: 0.4, muted: false });
    const play = vi.fn(async () => { setMedia(video, { paused: false }); });
    const pause = vi.fn(() => { setMedia(video, { paused: true }); });
    video.play = play;
    video.pause = pause;

    await expect(bridge.runMediaCommand('playPause')).resolves.toEqual({ fullscreenActive: false });
    expect(play).toHaveBeenCalledOnce();

    await bridge.runMediaCommand('playPause');
    expect(pause).toHaveBeenCalledOnce();

    await bridge.runMediaCommand('play');
    expect(play).toHaveBeenCalledTimes(2);

    await bridge.runMediaCommand('pause');
    expect(pause).toHaveBeenCalledTimes(2);
  });

  it('clamps seek and volume changes and ignores a missing value', async () => {
    const { video, bridge } = activatedBridge();
    setMedia(video, { paused: false, duration: 120, currentTime: 50, volume: 0.4, muted: false });

    await bridge.runMediaCommand('seekBy', 30);
    expect(video.currentTime).toBe(80);
    await bridge.runMediaCommand('seekBy', 1000);
    expect(video.currentTime).toBe(120);
    await bridge.runMediaCommand('seekBy', -1000);
    expect(video.currentTime).toBe(0);
    await bridge.runMediaCommand('seekBy');
    expect(video.currentTime).toBe(0);

    await bridge.runMediaCommand('volumeBy', 0.25);
    expect(video.volume).toBeCloseTo(0.65);
    await bridge.runMediaCommand('volumeBy', 10);
    expect(video.volume).toBe(1);
    await bridge.runMediaCommand('volumeBy', -10);
    expect(video.volume).toBe(0);
    await bridge.runMediaCommand('volumeBy');
    expect(video.volume).toBe(0);
  });

  it('toggles mute and ignores unknown commands', async () => {
    const { video, bridge } = activatedBridge();
    setMedia(video, { duration: 120, currentTime: 0, volume: 0.5, muted: false });

    await bridge.runMediaCommand('toggleMute');
    expect(video.muted).toBe(true);
    await bridge.runMediaCommand('toggleMute');
    expect(video.muted).toBe(false);

    await expect(bridge.runMediaCommand('unknownCommand')).resolves.toEqual({ fullscreenActive: false });
    expect(video.muted).toBe(false);
  });

  it('does not toggle fullscreen while isolation is active', async () => {
    const { bridge } = activatedBridge();
    const exitFullscreen = vi.fn(async () => undefined);
    defineDocumentValue('fullscreenElement', document.body);
    defineDocumentValue('exitFullscreen', exitFullscreen);

    await expect(bridge.runMediaCommand('toggleFullscreen')).resolves.toEqual({ fullscreenActive: true });
    expect(exitFullscreen).not.toHaveBeenCalled();
  });

  it('exits fullscreen for exitFullscreen and for toggleFullscreen without isolation', async () => {
    const video = makeVideo();
    document.body.appendChild(video);
    const session = new NativeIsolationSession();
    const bridge = new NativeInputBridge(session);
    const exitFullscreen = vi.fn(async () => { Reflect.deleteProperty(document, 'fullscreenElement'); });
    defineDocumentValue('exitFullscreen', exitFullscreen);

    defineDocumentValue('fullscreenElement', document.body);
    await expect(bridge.runMediaCommand('exitFullscreen')).resolves.toEqual({ fullscreenActive: false });
    expect(exitFullscreen).toHaveBeenCalledOnce();

    defineDocumentValue('fullscreenElement', document.body);
    await expect(bridge.runMediaCommand('toggleFullscreen')).resolves.toEqual({ fullscreenActive: false });
    expect(exitFullscreen).toHaveBeenCalledTimes(2);
  });

  it('returns the fullscreen state when no video exists', async () => {
    const bridge = new NativeInputBridge(new NativeIsolationSession());
    defineDocumentValue('fullscreenElement', document.body);

    await expect(bridge.runMediaCommand('play')).resolves.toEqual({ fullscreenActive: true });
  });
});

describe('NativeInputBridge pointer dispatch', () => {
  it('seeks from the bottom strip and continues scrubbing until release', () => {
    const { root, video, bridge } = activatedBridge();
    stubRect(root, { width: 640, height: 360 });
    setMedia(video, { duration: 120, currentTime: 0, volume: 0.5 });
    defineDocumentValue('elementFromPoint', vi.fn(() => video));
    const pointerdown = vi.fn();
    video.addEventListener('pointerdown', pointerdown);

    bridge.dispatchPointer({ event: 'down', x: 0.5, y: 0.95, button: 0, buttons: 1 });
    expect(video.currentTime).toBe(60);
    expect(pointerdown).not.toHaveBeenCalled();

    bridge.dispatchPointer({ event: 'move', x: 0.25, y: 0.5, button: 0, buttons: 1 });
    expect(video.currentTime).toBe(30);

    bridge.dispatchPointer({ event: 'up', x: 0.75, y: 0.5, button: 0, buttons: 0 });
    expect(video.currentTime).toBe(90);

    bridge.dispatchPointer({ event: 'down', x: 0.5, y: 0.5, button: 0, buttons: 1 });
    expect(video.currentTime).toBe(90);
    expect(pointerdown).toHaveBeenCalledOnce();
  });

  it('dispatches move, over events in order on the pointed target', () => {
    const video = makeVideo();
    const target = document.createElement('div');
    stubRect(target, { width: 200, height: 100 });
    document.body.append(video, target);
    defineDocumentValue('elementFromPoint', vi.fn(() => target));
    const seen: string[] = [];
    for (const type of ['pointermove', 'mousemove', 'pointerover', 'mouseover']) {
      target.addEventListener(type, () => seen.push(type));
    }
    const bridge = new NativeInputBridge(new NativeIsolationSession());

    bridge.dispatchPointer({ event: 'move', x: 0.1, y: 0.1, button: 0, buttons: 0 });

    expect(seen).toEqual(['pointermove', 'mousemove', 'pointerover', 'mouseover']);
  });

  it('applies the wheel volume fallback after 200 ms when the page did not handle it', () => {
    vi.useFakeTimers();
    const video = makeVideo();
    setMedia(video, { duration: 120, currentTime: 0, volume: 0.5 });
    const target = document.createElement('div');
    stubRect(target, { width: 200, height: 100 });
    document.body.append(video, target);
    defineDocumentValue('elementFromPoint', vi.fn(() => target));
    const wheel = vi.fn();
    target.addEventListener('wheel', wheel);
    const bridge = new NativeInputBridge(new NativeIsolationSession());

    bridge.dispatchPointer({ event: 'wheel', x: 0.5, y: 0.5, deltaY: -120 });

    expect(wheel).toHaveBeenCalledOnce();
    const event = wheel.mock.calls[0]?.[0] as WheelEvent;
    expect(event.deltaY).toBe(-120);
    expect(event.clientX).toBe(320);
    expect(video.volume).toBeCloseTo(0.5);

    vi.advanceTimersByTime(200);
    expect(video.volume).toBeCloseTo(0.55);
  });

  it('suppresses fullscreen control input and notifies on release', () => {
    const { root, bridge } = activatedBridge();
    stubRect(root, { width: 640, height: 360 });
    const button = document.createElement('button');
    button.setAttribute('aria-label', 'Fullscreen');
    stubRect(button, { x: 100, y: 100, width: 120, height: 40 });
    const span = document.createElement('span');
    stubRect(span, { x: 100, y: 100, width: 120, height: 40 });
    button.appendChild(span);
    root.appendChild(button);
    defineDocumentValue('elementFromPoint', vi.fn(() => span));
    const pointerdown = vi.fn();
    button.addEventListener('pointerdown', pointerdown);

    bridge.dispatchPointer({ event: 'down', x: 0.25, y: 0.5, button: 0, buttons: 1 });
    expect(pointerdown).not.toHaveBeenCalled();
    expect(document.getElementById('anime4k-native-notice')).toBeNull();

    bridge.dispatchPointer({ event: 'up', x: 0.25, y: 0.5, button: 2, buttons: 0 });
    expect(pointerdown).not.toHaveBeenCalled();
    expect(document.getElementById('anime4k-native-notice')?.textContent)
      .toBe('Native output is already fullscreen. Press Esc to exit.');
  });

  it('resolves the pointed element inside a shadow root', () => {
    const { bridge } = activatedBridge();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const shadow = host.attachShadow({ mode: 'open' });
    const button = document.createElement('button');
    button.setAttribute('aria-label', 'Settings');
    stubRect(button, { width: 100, height: 40 });
    shadow.appendChild(button);
    Object.defineProperty(shadow, 'elementFromPoint', { value: vi.fn(() => button), configurable: true });
    defineDocumentValue('elementFromPoint', vi.fn(() => host));
    const pointerdown = vi.fn();
    button.addEventListener('pointerdown', pointerdown);

    bridge.dispatchPointer({ event: 'down', x: 0.1, y: 0.1, button: 0, buttons: 1 });

    expect(pointerdown).toHaveBeenCalledOnce();
  });

  it('does nothing when no video exists', () => {
    const elementFromPoint = vi.fn(() => null);
    defineDocumentValue('elementFromPoint', elementFromPoint);
    const bridge = new NativeInputBridge(new NativeIsolationSession());

    expect(() => bridge.dispatchPointer({ event: 'down', x: 0.5, y: 0.5, button: 0, buttons: 1 })).not.toThrow();
    expect(elementFromPoint).not.toHaveBeenCalled();
  });
});

describe('OverlayManager construction and positioning', () => {
  it('places the host in the body and positions it over a visible video', () => {
    const player = document.createElement('div');
    document.body.appendChild(player);
    const video = makeVideo({ x: 10, y: 20, width: 640, height: 360 });
    video.dataset.anime4kVideoId = 'overlay-1';
    player.appendChild(video);

    trackOverlay(video);

    const host = document.querySelector('[data-anime4k-overlay-host="overlay-1"]') as HTMLElement;
    expect(host).not.toBeNull();
    expect(document.body.contains(host)).toBe(true);
    expect(host.style.display).toBe('block');
    expect(host.style.top).toBe('20px');
    expect(host.style.left).toBe('10px');
    expect(host.style.width).toBe('640px');
    expect(host.style.height).toBe('360px');
    expect(resizeObservers).toHaveLength(1);
    expect(resizeObservers[0]?.observe).toHaveBeenCalledWith(video);
  });

  it('keeps the host hidden for a video below the minimum size', () => {
    const video = makeVideo({ width: 100, height: 100 });
    document.body.appendChild(video);

    trackOverlay(video);

    const host = document.querySelector('[data-anime4k-overlay-host]') as HTMLElement;
    expect(host.style.display).toBe('none');
  });

  it('shows the host again after a disconnected video reconnects', () => {
    const video = makeVideo({ width: 640, height: 360 });
    document.body.appendChild(video);
    const manager = trackOverlay(video);
    const host = document.querySelector('[data-anime4k-overlay-host]') as HTMLElement;
    expect(host.style.display).toBe('block');

    vi.useFakeTimers();
    video.remove();
    manager.showCanvas();
    expect(host.style.display).toBe('none');

    document.body.appendChild(video);
    vi.advanceTimersByTime(1000);
    expect(host.style.display).toBe('block');
  });
});

describe('OverlayManager canvas lifecycle', () => {
  it('creates, sizes, shows and hides the canvas and restores video opacity', () => {
    const video = makeVideo({ width: 640, height: 360 });
    const parent = document.createElement('div');
    parent.appendChild(video);
    document.body.appendChild(parent);
    const manager = trackOverlay(video);

    const canvas = manager.getCanvas();
    expect(manager.getCanvas()).toBe(canvas);
    expect(canvas.getAttribute('aria-hidden')).toBe('true');
    expect(canvas.style.visibility).toBe('hidden');
    expect(manager.sizeCanvas(640, 360)).toBe(true);
    expect(manager.sizeCanvas(640, 360)).toBe(false);
    expect(manager.canvasSize()).toEqual({ width: 640, height: 360 });
    expect(manager.isCanvasVisible).toBe(false);

    manager.showCanvas();
    expect(canvas.parentNode).toBe(parent);
    expect(canvas.style.visibility).toBe('visible');
    expect(manager.isCanvasVisible).toBe(true);
    expect(video.style.opacity).toBe('0');

    manager.hideCanvas();
    expect(canvas.parentNode).toBeNull();
    expect(manager.isCanvasVisible).toBe(false);
    expect(video.style.opacity).toBe('');

    manager.hideCanvas();
    expect(video.style.opacity).toBe('');
  });

  it('replaces the previous manager for the same video id', () => {
    const video = makeVideo({ width: 640, height: 360 });
    video.dataset.anime4kVideoId = 'duplicate-video';
    document.body.appendChild(video);

    trackOverlay(video);
    trackOverlay(video);

    expect(document.querySelectorAll('[data-anime4k-overlay-host="duplicate-video"]')).toHaveLength(1);
  });

  it('detaches the host and canvas and restores opacity', () => {
    const video = makeVideo({ width: 640, height: 360 });
    document.body.appendChild(video);
    const manager = trackOverlay(video);
    const canvas = manager.getCanvas();
    manager.showCanvas();

    manager.detach();

    expect(document.querySelector('[data-anime4k-overlay-host]')).toBeNull();
    expect(canvas.parentNode).toBeNull();
    expect(video.style.opacity).toBe('');
  });

  it('reattaches to a replacement video and conceals the canvas', () => {
    const parent1 = document.createElement('div');
    const video1 = makeVideo({ width: 640, height: 360 });
    video1.dataset.anime4kVideoId = 'reattach-video';
    parent1.appendChild(video1);
    document.body.appendChild(parent1);
    const manager = trackOverlay(video1);
    const canvas = manager.getCanvas();
    manager.showCanvas();

    const parent2 = document.createElement('div');
    const video2 = makeVideo({ width: 640, height: 360 });
    parent2.appendChild(video2);
    document.body.appendChild(parent2);
    manager.reattach(video2);

    expect(video2.dataset.anime4kVideoId).toBe('reattach-video');
    expect(canvas.parentNode).toBe(parent2);
    expect(canvas.style.visibility).toBe('hidden');
    expect(manager.isCanvasVisible).toBe(false);
    expect(video1.style.opacity).toBe('');
  });

  it('destroys only once', () => {
    const video = makeVideo({ width: 640, height: 360 });
    document.body.appendChild(video);
    const manager = trackOverlay(video);

    manager.destroy();
    expect(document.querySelector('[data-anime4k-overlay-host]')).toBeNull();
    expect(() => manager.destroy()).not.toThrow();
  });
});

function bareOverlayWithPanel(): { overlay: OverlayManager; panel: HTMLDivElement } {
  const overlay = Object.create(OverlayManager.prototype) as OverlayManager;
  const panel = document.createElement('div');
  panel.hidden = true;
  (overlay as unknown as { statsPanel: HTMLDivElement }).statsPanel = panel;
  return { overlay, panel };
}

describe('OverlayManager stats', () => {
  it('shows plain stats and the overloaded class, then clears on null', () => {
    const { overlay, panel } = bareOverlayWithPanel();

    overlay.setStats({ fps: 60, renderMs: 4.5, droppedFrames: 3, warning: false });
    expect(panel.hidden).toBe(false);
    expect(panel.textContent).toBe('60.0 FPS  4.5 ms  3 dropped');
    expect(panel.classList.contains('overloaded')).toBe(false);

    overlay.setStats({ fps: 60, renderMs: 4.5, droppedFrames: 3, warning: true });
    expect(panel.classList.contains('overloaded')).toBe(true);

    overlay.setStats(null);
    expect(panel.hidden).toBe(true);
    expect(panel.textContent).toBe('');
  });

  it('shows enhanced frame counts and runner details for RealESRGAN stats', () => {
    const { overlay, panel } = bareOverlayWithPanel();

    overlay.setStats({
      fps: 60,
      renderMs: 4.5,
      droppedFrames: 3,
      warning: false,
      realesrgan: {
        readbackMs: 1.2,
        inferMs: 5.6,
        composeMs: 0.8,
        runnerPct: 80,
        gpuComposePct: 70,
        nativePct: 10,
        precision: 'int8',
        count: 42,
        enhancedFps: 30.5,
      },
    });

    expect(panel.children).toHaveLength(2);
    expect(panel.children[0]?.textContent).toBe('60.0 present / 30.5 enhance FPS  4.5 ms  3 dropped (42 enhanced)');
    expect(panel.children[1]?.textContent).toBe('readback 1.2ms  infer 5.6ms  compose 0.8ms (gpu, runner, INT8)');
  });

  it('falls back to the plain head and FP32 when enhanced counts are absent', () => {
    const { overlay, panel } = bareOverlayWithPanel();

    overlay.setStats({
      fps: 60,
      renderMs: 4.5,
      droppedFrames: 3,
      warning: false,
      realesrgan: {
        readbackMs: 1,
        inferMs: 2,
        composeMs: 3,
        runnerPct: 10,
        gpuComposePct: 10,
        nativePct: 90,
        count: 7,
      },
    });

    expect(panel.children[0]?.textContent).toBe('60.0 FPS  4.5 ms  3 dropped');
    expect(panel.children[1]?.textContent).toBe('readback 1.0ms  infer 2.0ms  compose 3.0ms (cpu, native-gpu, FP32)');
  });

  it('labels the majority runner at the 50 percent boundary', () => {
    expect(runnerLabelForStats({ nativePct: 50, runnerPct: 100 })).toBe('native-gpu');
    expect(runnerLabelForStats({ nativePct: 49, runnerPct: 50 })).toBe('runner');
    expect(runnerLabelForStats({ nativePct: 49, runnerPct: 49 })).toBe('main');
  });
});

describe('showEnhancementNotification', () => {
  it('deduplicates repeats, allows a new message and removes notifications after eight seconds', () => {
    vi.useFakeTimers();

    showEnhancementNotification('unique first notice');
    showEnhancementNotification('unique first notice');
    showEnhancementNotification('unique second notice');

    const notices = Array.from(document.body.children)
      .filter(element => element.textContent?.startsWith('Anime4K:'));
    expect(notices).toHaveLength(2);
    expect(notices[0]?.textContent).toBe('Anime4K: unique first notice');
    expect(notices[1]?.textContent).toBe('Anime4K: unique second notice');

    vi.advanceTimersByTime(8000);
    expect(Array.from(document.body.children)
      .filter(element => element.textContent?.startsWith('Anime4K:'))).toHaveLength(0);
  });
});

function singleTile(width: number, height: number, fill: (rgb: Float32Array) => void = () => undefined): TiledInferenceResult {
  const outWidth = width * 4;
  const outHeight = height * 4;
  const rgb = new Float32Array(3 * outWidth * outHeight);
  fill(rgb);
  return {
    tiles: [{ x: 0, y: 0, width, height, rgb }],
    featherWindow: 8,
    outWidth,
    outHeight,
  };
}

function makePipelineOutput(options: {
  outputWidth?: number;
  outputHeight?: number;
  inferenceWidth?: number;
  inferenceHeight?: number;
  gpu?: boolean;
  failBindGroup?: boolean;
} = {}) {
  const outputWidth = options.outputWidth ?? 64;
  const outputHeight = options.outputHeight ?? 64;
  const writeTexture = vi.fn();
  const buffers: Array<{ label?: string; destroy: ReturnType<typeof vi.fn> }> = [];
  const createBuffer = vi.fn((descriptor: GPUBufferDescriptor) => {
    const buffer = { label: descriptor.label, destroy: vi.fn() };
    buffers.push(buffer);
    return buffer;
  });
  const pass = {
    setPipeline: vi.fn(),
    setBindGroup: vi.fn(),
    dispatchWorkgroups: vi.fn(),
    end: vi.fn(),
  };
  const encoder = {
    beginComputePass: vi.fn(() => pass),
    finish: vi.fn(() => ({})),
  };
  const createBindGroup = options.failBindGroup
    ? vi.fn(() => { throw new Error('bind group unavailable'); })
    : vi.fn(() => ({}));
  const queue = {
    writeTexture,
    writeBuffer: vi.fn(),
    submit: vi.fn(),
    onSubmittedWorkDone: vi.fn(() => Promise.resolve()),
  };
  const device = {
    createShaderModule: vi.fn(() => ({})),
    createBindGroupLayout: vi.fn(() => ({})),
    createPipelineLayout: vi.fn(() => ({})),
    createComputePipeline: options.gpu
      ? vi.fn(() => ({}))
      : vi.fn(() => { throw new Error('no compute pipeline'); }),
    createBuffer,
    createBindGroup,
    createCommandEncoder: vi.fn(() => encoder),
    queue,
  };
  const texture = {
    width: outputWidth,
    height: outputHeight,
    format: 'rgba8unorm',
    createView: vi.fn(() => ({})),
    destroy: vi.fn(),
  };
  const notePresentedDropped = vi.fn();
  const output = new RealEsrganPipelineOutput(
    device as never,
    texture as never,
    outputWidth,
    outputHeight,
    options.inferenceWidth ?? outputWidth,
    options.inferenceHeight ?? outputHeight,
    new RealEsrganBufferPool(),
    notePresentedDropped,
  );
  return { output, writeTexture, notePresentedDropped, createBindGroup, buffers, pass, queue, texture };
}

describe('RealEsrganPipelineOutput', () => {
  beforeEach(() => {
    vi.stubGlobal('GPUBufferUsage', { COPY_DST: 1, MAP_READ: 2, STORAGE: 4, UNIFORM: 8 });
    vi.stubGlobal('GPUShaderStage', { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 });
    __setPixelsModuleForTests(null);
  });

  it('writes a tight RGBA result directly at the origin', () => {
    const { output, writeTexture, texture } = makePipelineOutput({ outputWidth: 64, outputHeight: 64 });
    const rgba = new Uint8Array(64 * 3 * 4).fill(7) as Uint8Array<ArrayBuffer>;

    output.writeRgbaResult(rgba, 64, 3);

    expect(writeTexture).toHaveBeenCalledOnce();
    expect(writeTexture.mock.calls[0]?.[0]).toEqual({ texture, origin: { x: 0, y: 0 } });
    expect(writeTexture.mock.calls[0]?.[1]).toBe(rgba);
    expect(writeTexture.mock.calls[0]?.[2]).toEqual({ bytesPerRow: 256, rowsPerImage: 3 });
    expect(writeTexture.mock.calls[0]?.[3]).toEqual([64, 3, 1]);
  });

  it('pads rows to the 256 byte alignment for a narrow RGBA result', () => {
    const { output, writeTexture } = makePipelineOutput({ outputWidth: 32, outputHeight: 2 });
    const rgba = new Uint8Array(32 * 2 * 4);
    for (let i = 0; i < rgba.length; i += 1) rgba[i] = i % 256;

    output.writeRgbaResult(rgba, 32, 2);

    const expected = new Uint8Array(512);
    expected.set(rgba.subarray(0, 128), 0);
    expected.set(rgba.subarray(128, 256), 256);
    expect(writeTexture).toHaveBeenCalledOnce();
    expect(Array.from(writeTexture.mock.calls[0]?.[1] as Uint8Array)).toEqual(Array.from(expected));
    expect(writeTexture.mock.calls[0]?.[2]).toEqual({ bytesPerRow: 256, rowsPerImage: 2 });
    expect(writeTexture.mock.calls[0]?.[3]).toEqual([32, 2, 1]);
  });

  it('pastes a cropped result and fills the bars only when the crop key changes', () => {
    const { output, writeTexture } = makePipelineOutput({
      outputWidth: 256, outputHeight: 256, inferenceWidth: 64, inferenceHeight: 64,
    });
    const crop: ContentRect = { x: 16, y: 16, width: 32, height: 32 };
    const rgba = new Uint8Array(128 * 128 * 4).fill(3) as Uint8Array<ArrayBuffer>;

    output.presentCroppedResult(rgba, 128, 128, crop, 0, 0);

    expect(writeTexture).toHaveBeenCalledTimes(5);
    expect(writeTexture.mock.calls.map(call => (call[0] as { origin: { x: number; y: number } }).origin))
      .toEqual([
        { x: 64, y: 64 },
        { x: 0, y: 0 },
        { x: 0, y: 192 },
        { x: 0, y: 64 },
        { x: 192, y: 64 },
      ]);
    expect(writeTexture.mock.calls.map(call => call[3])).toEqual([
      [128, 128, 1],
      [256, 64, 1],
      [256, 64, 1],
      [64, 128, 1],
      [64, 128, 1],
    ]);
    const topBar = writeTexture.mock.calls[1]?.[1] as Uint8Array;
    expect(topBar).toHaveLength(1024 * 64);
    expect(Array.from(topBar.subarray(0, 4))).toEqual([0, 0, 0, 255]);
    expect(topBar[topBar.length - 1]).toBe(255);

    output.presentCroppedResult(rgba, 128, 128, crop, 0, 0);
    expect(writeTexture).toHaveBeenCalledTimes(6);
  });

  it('rejects a cropped result that does not match its transport target', () => {
    const { output, writeTexture } = makePipelineOutput({
      outputWidth: 256, outputHeight: 256, inferenceWidth: 64, inferenceHeight: 64,
    });
    const rgba = new Uint8Array(16) as Uint8Array<ArrayBuffer>;

    expect(() => output.presentCroppedResult(
      rgba, 2, 2, { x: 0, y: 0, width: 64, height: 64 }, 128, 128,
    )).toThrow('RealESRGAN crop result 2x2 does not match its transport target 128x128.');
    expect(writeTexture).not.toHaveBeenCalled();
  });

  it('drops unfittable crops, resets the counter on success and fails after four consecutive skips', () => {
    const { output, writeTexture, notePresentedDropped } = makePipelineOutput({
      outputWidth: 256, outputHeight: 256, inferenceWidth: 64, inferenceHeight: 64,
    });
    const skipCrop: ContentRect = { x: 48, y: 0, width: 16, height: 64 };
    const rgba = new Uint8Array(256 * 256 * 4) as Uint8Array<ArrayBuffer>;

    output.presentCroppedResult(rgba, 256, 256, skipCrop, 0, 0);
    output.presentCroppedResult(rgba, 256, 256, skipCrop, 0, 0);
    expect(notePresentedDropped).toHaveBeenCalledTimes(2);
    expect(writeTexture).not.toHaveBeenCalled();

    output.presentCroppedResult(rgba, 256, 256, { x: 0, y: 0, width: 64, height: 64 }, 0, 0);
    expect(writeTexture).toHaveBeenCalledOnce();

    output.presentCroppedResult(rgba, 256, 256, skipCrop, 0, 0);
    output.presentCroppedResult(rgba, 256, 256, skipCrop, 0, 0);
    output.presentCroppedResult(rgba, 256, 256, skipCrop, 0, 0);
    expect(() => output.presentCroppedResult(rgba, 256, 256, skipCrop, 0, 0))
      .toThrow('RealESRGAN crop result 256x256 cannot be presented in 256x256 (4 consecutive skips).');
    expect(notePresentedDropped).toHaveBeenCalledTimes(6);
    expect(writeTexture).toHaveBeenCalledOnce();
  });

  it('resets the crop skip counter on a direct RGBA write', () => {
    const { output, notePresentedDropped } = makePipelineOutput({
      outputWidth: 256, outputHeight: 256, inferenceWidth: 64, inferenceHeight: 64,
    });
    const skipCrop: ContentRect = { x: 48, y: 0, width: 16, height: 64 };
    const rgba = new Uint8Array(256 * 256 * 4) as Uint8Array<ArrayBuffer>;

    output.presentCroppedResult(rgba, 256, 256, skipCrop, 0, 0);
    output.presentCroppedResult(rgba, 256, 256, skipCrop, 0, 0);
    output.presentCroppedResult(rgba, 256, 256, skipCrop, 0, 0);
    output.writeRgbaResult(rgba, 256, 256);
    output.presentCroppedResult(rgba, 256, 256, skipCrop, 0, 0);
    output.presentCroppedResult(rgba, 256, 256, skipCrop, 0, 0);
    output.presentCroppedResult(rgba, 256, 256, skipCrop, 0, 0);

    expect(notePresentedDropped).toHaveBeenCalledTimes(6);
  });

  it('composes a single full cover tile on the CPU and writes packed RGBA', () => {
    const { output, writeTexture, texture } = makePipelineOutput({ outputWidth: 64, outputHeight: 64 });
    const tiled = singleTile(16, 16, rgb => {
      rgb[0] = 1;
      rgb[4096] = 0.5;
      rgb[8192] = 0;
      rgb[1] = 2;
      rgb[4097] = -1;
      rgb[8193] = 0;
    });

    expect(output.writeComposedResult(tiled)).toBe(false);

    expect(writeTexture).toHaveBeenCalledOnce();
    expect(writeTexture.mock.calls[0]?.[0]).toEqual({ texture });
    const source = writeTexture.mock.calls[0]?.[1] as Uint8Array;
    expect(Array.from(source.subarray(0, 8))).toEqual([255, 128, 0, 255, 255, 0, 0, 255]);
    expect(writeTexture.mock.calls[0]?.[2]).toEqual({ bytesPerRow: 256, rowsPerImage: 64 });
    expect(writeTexture.mock.calls[0]?.[3]).toEqual([64, 64, 1]);
  });

  it('stretches a mismatched composed size with nearest neighbor sampling', () => {
    const { output, writeTexture } = makePipelineOutput({ outputWidth: 64, outputHeight: 64 });
    const rgb = new Float32Array(3 * 32 * 32);

    expect(output.writeComposedResult(singleTile(8, 8))).toBe(false);

    expect(writeTexture).toHaveBeenCalledOnce();
    expect(writeTexture.mock.calls[0]?.[3]).toEqual([64, 64, 1]);
    expect(rgb).toHaveLength(3072);
  });

  it('stretches planar RGB with nearest neighbor sampling and clamping', () => {
    const { output, writeTexture, texture } = makePipelineOutput({ outputWidth: 4, outputHeight: 2 });
    const planar = new Float32Array([
      1, 0, 0.5, 2,
      0, 1, -1, 0.25,
      0.5, 0.25, 1, 0,
    ]);

    output.stretchNearestNeighbor(planar, 2, 2);

    expect(writeTexture).toHaveBeenCalledOnce();
    expect(writeTexture.mock.calls[0]?.[0]).toEqual({ texture });
    const source = writeTexture.mock.calls[0]?.[1] as Uint8Array;
    expect(Array.from(source.subarray(0, 16))).toEqual([
      255, 0, 128, 255, 255, 0, 128, 255, 0, 255, 64, 255, 0, 255, 64, 255,
    ]);
    expect(Array.from(source.subarray(256, 272))).toEqual([
      128, 0, 255, 255, 128, 0, 255, 255, 255, 64, 0, 255, 255, 64, 0, 255,
    ]);
    expect(writeTexture.mock.calls[0]?.[2]).toEqual({ bytesPerRow: 256, rowsPerImage: 2 });
    expect(writeTexture.mock.calls[0]?.[3]).toEqual([4, 2, 1]);
  });

  it('presents a cropped composed single tile with side bars', () => {
    const { output, writeTexture } = makePipelineOutput({
      outputWidth: 256, outputHeight: 256, inferenceWidth: 64, inferenceHeight: 64,
    });
    const tiled = singleTile(32, 64, rgb => {
      rgb[0] = 1;
    });

    expect(output.writeCroppedComposedResult(tiled, { x: 16, y: 0, width: 32, height: 64 })).toBe(false);

    expect(writeTexture).toHaveBeenCalledTimes(3);
    expect(writeTexture.mock.calls.map(call => (call[0] as { origin: { x: number; y: number } }).origin))
      .toEqual([{ x: 64, y: 0 }, { x: 0, y: 0 }, { x: 192, y: 0 }]);
    const source = writeTexture.mock.calls[0]?.[1] as Uint8Array;
    expect(Array.from(source.subarray(0, 4))).toEqual([255, 0, 0, 255]);
  });

  it('drops a multi tile CPU compose when the pixels module is unavailable', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const { output, writeTexture, notePresentedDropped } = makePipelineOutput({ outputWidth: 64, outputHeight: 32 });
      const tileRgb = () => new Float32Array(3 * 32 * 32);
      const tiled: TiledInferenceResult = {
        tiles: [
          { x: 0, y: 0, width: 8, height: 8, rgb: tileRgb() },
          { x: 8, y: 0, width: 8, height: 8, rgb: tileRgb() },
        ],
        featherWindow: 4,
        outWidth: 64,
        outHeight: 32,
      };

      expect(output.writeComposedResult(tiled)).toBe(false);
      expect(notePresentedDropped).toHaveBeenCalledOnce();
      expect(writeTexture).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('uses the GPU composer when it composes successfully', () => {
    const { output, writeTexture, pass, queue } = makePipelineOutput({ outputWidth: 64, outputHeight: 64, gpu: true });

    expect(output.writeComposedResult(singleTile(16, 16))).toBe(true);

    expect(writeTexture).not.toHaveBeenCalled();
    expect(queue.submit).toHaveBeenCalledOnce();
    expect(pass.dispatchWorkgroups).toHaveBeenCalledWith(8, 8);
  });

  it('falls back to the CPU stretch when the GPU composer declines an oversized result', () => {
    const { output, writeTexture, queue } = makePipelineOutput({ outputWidth: 64, outputHeight: 64, gpu: true });

    expect(output.writeComposedResult(singleTile(32, 32))).toBe(false);
    expect(writeTexture).toHaveBeenCalledOnce();
    expect(writeTexture.mock.calls[0]?.[3]).toEqual([64, 64, 1]);

    expect(output.writeComposedResult(singleTile(16, 16))).toBe(true);
    expect(queue.submit).toHaveBeenCalledOnce();
  });

  it('retires the GPU composer after three failures and then uses the CPU path', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const { output, writeTexture, createBindGroup, buffers } =
        makePipelineOutput({ outputWidth: 64, outputHeight: 64, gpu: true, failBindGroup: true });
      const tiled = singleTile(16, 16);

      expect(output.writeComposedResult(tiled)).toBe(false);
      expect(output.writeComposedResult(tiled)).toBe(false);
      expect(output.writeComposedResult(tiled)).toBe(false);
      expect(buffers[0]?.destroy).toHaveBeenCalledOnce();

      expect(output.writeComposedResult(tiled)).toBe(false);
      expect(createBindGroup).toHaveBeenCalledTimes(3);
      expect(writeTexture).toHaveBeenCalledTimes(4);

      output.destroy();
      expect(buffers[0]?.destroy).toHaveBeenCalledOnce();
    } finally {
      warn.mockRestore();
    }
  });

  it('destroys the GPU composer buffers once', () => {
    const { output, buffers } = makePipelineOutput({ outputWidth: 64, outputHeight: 64, gpu: true });

    output.destroy();
    output.destroy();

    expect(buffers[0]?.destroy).toHaveBeenCalledOnce();
  });
});
