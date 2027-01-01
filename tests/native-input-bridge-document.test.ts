// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NativeInputBridge, NativeIsolationSession } from '../src/core/native-isolation';
import { defineDocumentValue, makeVideo, resetDocument, setMedia, stubRect } from './dom-fixtures';

afterEach(resetDocument);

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
