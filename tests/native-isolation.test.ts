// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NativeIsolationSession, showNotice } from '../src/core/native-isolation';
import { defineDocumentValue, makeVideo, resetDocument, setMedia, stubRect } from './dom-fixtures';

afterEach(resetDocument);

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
