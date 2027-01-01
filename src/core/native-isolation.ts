import { log } from '../utils/logger';
import { visitVideosDeep } from './dom-tree-walker';
import { clampNativePointerCoords } from '../native/protocol';
import { resolveNativePointerGesture } from '../shared/native-gesture-resolution';
import type { NativePointerPayload } from '../shared/runtime-messages';
import { fullscreenContainsVideo } from '../shared/fullscreen-video';
import {
  choosePlayerSurface,
  selectNativeCaptureSurfaceScope,
} from '../shared/player-surface';
import {
  calculateIntrinsicCaptureStage,
  type IntrinsicCaptureStage,
} from '../shared/intrinsic-capture';

const VIDEO_ID_ATTRIBUTE = 'data-anime4k-video-id';
const NATIVE_ROOT_ATTRIBUTE = 'data-anime4k-native-root';
const NATIVE_VIDEO_ATTRIBUTE = 'data-anime4k-native-video';
const NATIVE_DOCUMENT_ATTRIBUTE = 'data-anime4k-native-document';
const NATIVE_KEEP_ATTRIBUTE = 'data-anime4k-native-keep';
const NATIVE_STYLE_ID = 'anime4k-native-isolation-style';

interface IsolationState {
  sessionId: string;
  nonce: string;
  originalTitle: string;
  root: HTMLElement;
  video: HTMLVideoElement | null;
  markedHosts: HTMLElement[];
  originalRootStyle?: string | null | undefined;
  originalVideoStyle?: string | null | undefined;
  captureStage?: IntrinsicCaptureStage | undefined;
}

interface DirectTitleState {
  sessionId: string;
  nonce: string;
  originalTitle: string;
}

export class NativeIsolationSession {
  private isolation: IsolationState | null = null;
  private directTitle: DirectTitleState | null = null;
  private readonly restoreListeners = new Set<() => void>();

  onRestore(listener: () => void): void {
    this.restoreListeners.add(listener);
  }

  get active(): IsolationState | null {
    return this.isolation;
  }

  get activeVideo(): HTMLVideoElement | null {
    return this.isolation?.video ?? null;
  }

  get activeRoot(): HTMLElement | null {
    return this.isolation?.root ?? null;
  }

  get isolationSessionId(): string | null {
    return this.isolation?.sessionId ?? null;
  }

  get directTitleSessionId(): string | null {
    return this.directTitle?.sessionId ?? null;
  }


  findVideosDeep(root: Document | ShadowRoot = document): HTMLVideoElement[] {
    const videos: HTMLVideoElement[] = [];
    visitVideosDeep(root, { onVideo: video => videos.push(video) });
    return videos;
  }

  private visibleRect(element: Element): DOMRect | null {
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const style = getComputedStyle(element);
    const visible = style.display !== 'none'
      && style.visibility !== 'hidden'
      && Number(style.opacity || '1') > 0;
    return visible ? rect : null;
  }

  selectVideo(videoId?: string): HTMLVideoElement | null {
    const videos = this.findVideosDeep();
    if (videoId) {
      const exact = videos.find(video => video.getAttribute(VIDEO_ID_ATTRIBUTE) === videoId);
      if (exact) return exact;
    }
    let selected: HTMLVideoElement | null = null;
    let selectedArea = 0;
    for (const video of videos) {
      const rect = this.visibleRect(video);
      if (!rect) continue;
      const area = rect.width * rect.height;
      if (area > selectedArea) {
        selected = video;
        selectedArea = area;
      }
    }
    return selected;
  }

  chooseCaptureRoot(video: HTMLVideoElement): HTMLElement {
    const fullscreenElement = document.fullscreenElement;
    const scope = selectNativeCaptureSurfaceScope({
      hasLocalFullscreenElement: fullscreenElement instanceof HTMLElement,
      fullscreenContainsVideo: fullscreenContainsVideo(fullscreenElement, video),
    });
    if (scope === 'fullscreen' && fullscreenElement instanceof HTMLElement) return fullscreenElement;
    return choosePlayerSurface(video, fullscreenElement);
  }

  intrinsicCaptureStage(video: HTMLVideoElement): IntrinsicCaptureStage {
    const rect = video.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    return calculateIntrinsicCaptureStage({
      intrinsicWidth: video.videoWidth || Math.round(rect.width * dpr),
      intrinsicHeight: video.videoHeight || Math.round(rect.height * dpr),
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      devicePixelRatio: dpr,
    });
  }


  private ensureIsolationStyle(captureStage?: IntrinsicCaptureStage): void {
    const style = document.getElementById(NATIVE_STYLE_ID) as HTMLStyleElement | null
      ?? document.createElement('style');
    style.id = NATIVE_STYLE_ID;
    const rootGeometry = captureStage
      ? `
      inset: auto !important;
      left: ${captureStage.left}px !important;
      top: ${captureStage.top}px !important;
      right: auto !important;
      bottom: auto !important;
      width: ${captureStage.width}px !important;
      height: ${captureStage.height}px !important;`
      : `
      inset: 0 !important;
      width: 100vw !important;
      height: 100vh !important;`;
    const css = `
    html[${NATIVE_DOCUMENT_ATTRIBUTE}] {
      background: #000 !important;
      color-scheme: dark !important;
      overflow: hidden !important;
    }
    html[${NATIVE_DOCUMENT_ATTRIBUTE}] body {
      background: #000 !important;
      overflow: hidden !important;
      width: 100% !important;
      height: 100% !important;
      margin: 0 !important;
      padding: 0 !important;
    }
    html[${NATIVE_DOCUMENT_ATTRIBUTE}] body * {
      visibility: hidden !important;
    }
    html[${NATIVE_DOCUMENT_ATTRIBUTE}] [${NATIVE_ROOT_ATTRIBUTE}],
    html[${NATIVE_DOCUMENT_ATTRIBUTE}] [${NATIVE_ROOT_ATTRIBUTE}] *,
    html[${NATIVE_DOCUMENT_ATTRIBUTE}] [${NATIVE_KEEP_ATTRIBUTE}],
    html[${NATIVE_DOCUMENT_ATTRIBUTE}] [${NATIVE_KEEP_ATTRIBUTE}] * {
      visibility: visible !important;
    }
    html[${NATIVE_DOCUMENT_ATTRIBUTE}] [${NATIVE_ROOT_ATTRIBUTE}] {
      position: fixed !important;
      ${rootGeometry}
      z-index: 2147483646 !important;
      display: block !important;
      box-sizing: border-box !important;
      max-width: none !important;
      max-height: none !important;
      margin: 0 !important;
      border: 0 !important;
      transform: none !important;
      background: #000 !important;
      overflow: hidden !important;
    }
    html[${NATIVE_DOCUMENT_ATTRIBUTE}] video[${NATIVE_VIDEO_ATTRIBUTE}]:not([${NATIVE_ROOT_ATTRIBUTE}]) {
      position: absolute !important;
      inset: 0 !important;
      display: block !important;
      width: 100% !important;
      height: 100% !important;
      max-width: none !important;
      max-height: none !important;
      object-fit: contain !important;
      background: #000 !important;
    }
    html[${NATIVE_DOCUMENT_ATTRIBUTE}] video[${NATIVE_VIDEO_ATTRIBUTE}][${NATIVE_ROOT_ATTRIBUTE}] {
      object-fit: contain !important;
    }
    html[${NATIVE_DOCUMENT_ATTRIBUTE}] iframe[${NATIVE_ROOT_ATTRIBUTE}] {
      border: 0 !important;
    }
  `;
    if (style.textContent !== css) style.textContent = css;
    if (!style.isConnected) (document.head ?? document.documentElement).appendChild(style);
  }

  activate(
    sessionId: string,
    nonce: string,
    root: HTMLElement,
    video: HTMLVideoElement | null,
    captureStage?: IntrinsicCaptureStage,
  ): IsolationState {
    if (this.isolation && this.isolation.sessionId !== sessionId) {
      this.restore(this.isolation.sessionId);
    }
    const shadowHosts = (element: Node): HTMLElement[] => {
      const hosts: HTMLElement[] = [];
      let containingRoot: Node = element.getRootNode();
      while (containingRoot instanceof ShadowRoot) {
        const host = containingRoot.host as HTMLElement;
        if (!hosts.includes(host)) hosts.push(host);
        containingRoot = host.getRootNode();
      }
      return hosts;
    };
    if (!this.isolation) {
      this.isolation = {
        sessionId,
        nonce,
        originalTitle: document.title,
        root,
        video,
        markedHosts: shadowHosts(root),
        originalRootStyle: root.getRootNode() instanceof ShadowRoot ? root.getAttribute('style') : undefined,
        originalVideoStyle: video?.getRootNode() instanceof ShadowRoot ? video.getAttribute('style') : undefined,
        captureStage,
      };
    } else {
      const previous = this.isolation;
      if (previous.root !== root) {
        previous.root.removeAttribute(NATIVE_ROOT_ATTRIBUTE);
        previous.markedHosts.forEach(host => host.removeAttribute(NATIVE_KEEP_ATTRIBUTE));
        previous.originalRootStyle = root.getRootNode() instanceof ShadowRoot ? root.getAttribute('style') : undefined;
      }
      if (previous.video && previous.video !== video) {
        previous.video.removeAttribute(NATIVE_VIDEO_ATTRIBUTE);
        if (previous.originalVideoStyle !== undefined) {
          if (previous.originalVideoStyle === null) previous.video.removeAttribute('style');
          else previous.video.setAttribute('style', previous.originalVideoStyle);
        }
        previous.originalVideoStyle = video?.getRootNode() instanceof ShadowRoot ? video.getAttribute('style') : undefined;
      }
      previous.root = root;
      previous.video = video;
      previous.nonce = nonce;
      previous.captureStage = captureStage;
      previous.markedHosts = shadowHosts(root);
    }
    const isolation = this.isolation;
    if (!isolation) throw new Error('Native isolation state missing after activation.');
    this.ensureIsolationStyle(captureStage);
    document.documentElement.setAttribute(NATIVE_DOCUMENT_ATTRIBUTE, sessionId);
    root.setAttribute(NATIVE_ROOT_ATTRIBUTE, sessionId);
    video?.setAttribute(NATIVE_VIDEO_ATTRIBUTE, sessionId);
    isolation.markedHosts.forEach(host => host.setAttribute(NATIVE_KEEP_ATTRIBUTE, sessionId));

    if (root.getRootNode() instanceof ShadowRoot) {
      const geometry: Record<string, string> = captureStage
        ? {
            inset: 'auto', left: `${captureStage.left}px`, top: `${captureStage.top}px`,
            right: 'auto', bottom: 'auto', width: `${captureStage.width}px`, height: `${captureStage.height}px`,
          }
        : { inset: '0', width: '100vw', height: '100vh' };
      const rootStyle: Record<string, string> = {
        position: 'fixed', zIndex: '2147483646', display: 'block',
        'box-sizing': 'border-box', ...geometry, 'max-width': 'none',
        'max-height': 'none', margin: '0', border: '0', transform: 'none',
        background: '#000', overflow: 'hidden', visibility: 'visible',
      };
      Object.entries(rootStyle).forEach(([property, value]) => root.style.setProperty(property, value, 'important'));
    }
    if (video?.getRootNode() instanceof ShadowRoot) {
      const videoStyle: Record<string, string> = {
        width: '100%', height: '100%', 'max-width': 'none', 'max-height': 'none',
        'object-fit': 'contain', background: '#000', visibility: 'visible',
      };
      Object.entries(videoStyle).forEach(([property, value]) => video.style.setProperty(property, value, 'important'));
    }
    this.setNonceMarker(isolation);
    return isolation;
  }

  restore(sessionId?: string, originalTitle?: string): void {
    if (this.isolation && sessionId && this.isolation.sessionId !== sessionId) return;
    const state = this.isolation;

    document.documentElement.removeAttribute(NATIVE_DOCUMENT_ATTRIBUTE);
    document.getElementById(NATIVE_STYLE_ID)?.remove();

    if (state) {
      state.root.removeAttribute(NATIVE_ROOT_ATTRIBUTE);
      state.video?.removeAttribute(NATIVE_VIDEO_ATTRIBUTE);
      state.markedHosts.forEach(host => host.removeAttribute(NATIVE_KEEP_ATTRIBUTE));
      if (state.originalRootStyle !== undefined) {
        if (state.originalRootStyle === null) state.root.removeAttribute('style');
        else state.root.setAttribute('style', state.originalRootStyle);
      }
      if (state.video && state.originalVideoStyle !== undefined) {
        if (state.originalVideoStyle === null) state.video.removeAttribute('style');
        else state.video.setAttribute('style', state.originalVideoStyle);
      }
      const marker = `[AniWebScale:${state.nonce}]`;
      if (document.title.startsWith(marker)) document.title = state.originalTitle;
    } else {
      document.querySelectorAll(`[${NATIVE_ROOT_ATTRIBUTE}]`).forEach(element => {
        element.removeAttribute(NATIVE_ROOT_ATTRIBUTE);
      });
      this.findVideosDeep().forEach(video => video.removeAttribute(NATIVE_VIDEO_ATTRIBUTE));
      if (originalTitle && document.title.startsWith('[AniWebScale:')) {
        document.title = originalTitle;
      }
    }
    this.isolation = null;
    this.restoreListeners.forEach(listener => listener());
  }

  reattachVideo(videoId: string, video: HTMLVideoElement): void {
    if (!this.isolation
        || videoId !== this.isolation.video?.getAttribute(VIDEO_ID_ATTRIBUTE)) return;
    const { sessionId, nonce, originalTitle, captureStage } = this.isolation;
    this.restore(sessionId, originalTitle);
    const nextStage = captureStage ? this.intrinsicCaptureStage(video) : undefined;
    const next = this.activate(
      sessionId,
      nonce,
      this.chooseCaptureRoot(video),
      video,
      nextStage,
    );
    next.originalTitle = originalTitle;
    this.setNonceMarker(next);
  }


  private setNonceMarker(state: IsolationState): void {
    const marker = `[AniWebScale:${state.nonce}]`;
    if (!document.title.startsWith(marker)) document.title = `${marker} ${state.originalTitle}`;
  }

  private setDirectNonceTitle(sessionId: string, nonce: string): string {
    if (this.directTitle && this.directTitle.sessionId !== sessionId) this.restoreDirectTitle();
    this.directTitle ??= { sessionId, nonce, originalTitle: document.title };
    this.directTitle.nonce = nonce;
    const marker = `[AniWebScale:${nonce}]`;
    if (!document.title.startsWith(marker)) document.title = `${marker} ${this.directTitle.originalTitle}`;
    return this.directTitle.originalTitle;
  }

  restoreDirectTitle(sessionId?: string, originalTitle?: string): void {
    if (this.directTitle && sessionId && this.directTitle.sessionId !== sessionId) return;
    if (this.directTitle) {
      const marker = `[AniWebScale:${this.directTitle.nonce}]`;
      if (document.title.startsWith(marker)) document.title = this.directTitle.originalTitle;
    } else if (originalTitle && document.title.startsWith('[AniWebScale:')) {
      document.title = originalTitle;
    }
    this.directTitle = null;
  }

  applyNonceTitle(
    sessionId: string,
    nonce: string,
  ): { originalTitle?: string } {
    return { originalTitle: this.setDirectNonceTitle(sessionId, nonce) };
  }
}

type NativePointerInput = NativePointerPayload;

const INTERACTIVE_TARGET_SELECTOR = 'button, input, [role="button"], [role="slider"]';

interface PendingFallback {
  command: string;
  value?: number;
  before: {
    paused: boolean;
    currentTime: number;
    volume: number;
    muted: boolean;
    fullscreen: Element | null;
  };
}

export class NativeInputBridge {
  private nativeSeekScrubbing = false;
  private lastHoverTarget: Element | null = null;
  private noVideoUntil = 0;
  private fallbackTimer: number | undefined;
  private pendingFallback: PendingFallback | null = null;

  constructor(private readonly isolation: NativeIsolationSession) {
    this.isolation.onRestore(() => {
      this.nativeSeekScrubbing = false;
      this.lastHoverTarget = null;
      this.clearFallbackTimer();
    });
  }

  private clearFallbackTimer(): void {
    if (this.fallbackTimer !== undefined) {
      window.clearTimeout(this.fallbackTimer);
      this.fallbackTimer = undefined;
    }
    this.pendingFallback = null;
  }

  private dispatchPointerMove(
    target: Element,
    clientX: number,
    clientY: number,
    message: NativePointerInput,
  ): void {
    target.dispatchEvent(new PointerEvent('pointermove', {
      bubbles: true,
      cancelable: true,
      composed: true,
      pointerId: 1,
      pointerType: 'mouse',
      isPrimary: true,
      clientX,
      clientY,
      button: message.button ?? 0,
      buttons: message.buttons ?? 0,
      shiftKey: message.shiftKey === true,
      ctrlKey: message.ctrlKey === true,
      altKey: message.altKey === true,
    }));
    target.dispatchEvent(new MouseEvent('mousemove', {
      bubbles: true,
      cancelable: true,
      composed: true,
      clientX,
      clientY,
      button: message.button !== undefined ? Math.max(0, message.button) : 0,
      buttons: message.buttons ?? 0,
      shiftKey: message.shiftKey === true,
      ctrlKey: message.ctrlKey === true,
      altKey: message.altKey === true,
    }));
    if (this.lastHoverTarget !== target) {
      this.lastHoverTarget = target;
      target.dispatchEvent(new PointerEvent('pointerover', {
        bubbles: true, cancelable: true, composed: true,
        pointerId: 1, pointerType: 'mouse', isPrimary: true,
        clientX, clientY, button: 0, buttons: 0,
      }));
      target.dispatchEvent(new MouseEvent('mouseover', {
        bubbles: true, cancelable: true, composed: true,
        clientX, clientY, button: 0, buttons: 0,
      }));
    }
  }

  dispatchPointer(message: NativePointerInput): void {
    const video = this.isolation.activeVideo
      ?? (this.noVideoUntil > performance.now() && message.event === 'move'
        ? null
        : this.isolation.selectVideo());
    if (!video) {
      if (message.event === 'move') this.noVideoUntil = performance.now() + 1000;
      return;
    }
    const root = this.isolation.activeRoot ?? this.isolation.activeVideo ?? video;
    const rect = root.getBoundingClientRect();
    const { x: normalizedX, y: normalizedY } = clampNativePointerCoords(
      Number(message.x),
      Number(message.y),
    );
    const clientX = rect.left + normalizedX * rect.width;
    const clientY = rect.top + normalizedY * rect.height;
    let target: Element | null = document.elementFromPoint(clientX, clientY);
    while (target?.shadowRoot) {
      const nested = target.shadowRoot.elementFromPoint(clientX, clientY);
      if (!nested || nested === target) break;
      target = nested;
    }
    target ??= video;

    if (message.event === 'move' && !this.nativeSeekScrubbing) {
      this.dispatchPointerMove(target, clientX, clientY, message);
      return;
    }

    if (message.event !== 'move') this.lastHoverTarget = null;
    const semanticTarget = target.closest(INTERACTIVE_TARGET_SELECTOR) ?? target;
    const descriptor = [
      semanticTarget.tagName,
      semanticTarget.id,
      semanticTarget.className,
      semanticTarget.getAttribute('type'),
      semanticTarget.getAttribute('role'),
      semanticTarget.getAttribute('aria-label'),
      semanticTarget.getAttribute('title'),
      semanticTarget.getAttribute('data-testid'),
    ].filter(value => typeof value === 'string').join(' ');
    const targetRect = semanticTarget.getBoundingClientRect();
    const targetRatioX = targetRect.width > 0 ? (clientX - targetRect.left) / targetRect.width : normalizedX;
    const interactiveTarget = semanticTarget.matches(INTERACTIVE_TARGET_SELECTOR);

    const resolution = resolveNativePointerGesture({
      event: message.event,
      button: message.button ?? 0,
      buttons: message.buttons ?? 0,
      normalizedX,
      normalizedY,
      deltaY: message.deltaY ?? 0,
      duration: video.duration,
      currentTime: video.currentTime,
      volume: video.volume,
      descriptor,
      targetIsVideo: semanticTarget === video,
      targetRatioX,
      interactiveTarget,
      hasIsolation: this.isolation.active !== null,
      scrubbing: this.nativeSeekScrubbing,
    });
    this.nativeSeekScrubbing = resolution.scrubbing;

    if (resolution.kind === 'seek') {
      if (resolution.seekTime !== undefined
          && Math.abs(video.currentTime - resolution.seekTime) > 0.01) {
        video.currentTime = resolution.seekTime;
      }
      return;
    }

    if (resolution.kind === 'suppress-fullscreen-control') {
      if (resolution.notify) {
        showNotice('Native output is already fullscreen. Press Esc to exit.');
      }
      return;
    }

    const scheduleDirectFallback = () => {
      const fallback = resolution.fallback;
      if (!fallback) return;
      const pending = this.pendingFallback;
      if (pending && pending.command === fallback.command
          && (fallback.command === 'volumeBy' || fallback.command === 'seekBy')) {
        pending.value = (pending.value ?? 0) + (fallback.value ?? 0);
      } else {
        this.pendingFallback = {
          command: fallback.command,
          ...(fallback.value !== undefined ? { value: fallback.value } : {}),
          before: {
            paused: video.paused,
            currentTime: video.currentTime,
            volume: video.volume,
            muted: video.muted,
            fullscreen: document.fullscreenElement,
          },
        };
      }
      if (this.fallbackTimer !== undefined) return;
      this.fallbackTimer = window.setTimeout(() => {
        this.fallbackTimer = undefined;
        const pendingFallback = this.pendingFallback;
        this.pendingFallback = null;
        if (!pendingFallback) return;
        const { command: fallbackCommand, value, before } = pendingFallback;
        const expectedSeekTime = Math.min(video.duration || Number.MAX_SAFE_INTEGER,
          Math.max(0, before.currentTime + (value ?? 0)));
        const expectedVolume = Math.min(1, Math.max(0, before.volume + (value ?? 0)));
        const needsFallback = fallbackCommand === 'playPause' ? video.paused === before.paused
          : fallbackCommand === 'seekBy' ? Math.abs(video.currentTime - expectedSeekTime) > 0.5
            : fallbackCommand === 'volumeBy' ? Math.abs(video.volume - expectedVolume) > 0.01
              : fallbackCommand === 'toggleMute' ? video.muted === before.muted
                : document.fullscreenElement === before.fullscreen;
        const command = fallbackCommand === 'toggleFullscreen' && document.fullscreenElement
          ? 'exitFullscreen'
          : fallbackCommand;
        if (needsFallback) void this.runMediaCommand(command, value).catch(error => { log.debug('[NativeIsolation] Media command fallback failed', error); });
      }, 200);
    };

    if (message.event === 'wheel') {
      target.dispatchEvent(new WheelEvent('wheel', {
        bubbles: true,
        cancelable: true,
        clientX,
        clientY,
        deltaX: message.deltaX ?? 0,
        deltaY: message.deltaY ?? 0,
        shiftKey: message.shiftKey === true,
        ctrlKey: message.ctrlKey === true,
        altKey: message.altKey === true,
      }));
      scheduleDirectFallback();
      return;
    }

    const eventType = message.event === 'down' ? 'pointerdown'
      : message.event === 'up' ? 'pointerup'
        : 'pointermove';
    target.dispatchEvent(new PointerEvent(eventType, {
      bubbles: true,
      cancelable: true,
      composed: true,
      pointerId: 1,
      pointerType: 'mouse',
      isPrimary: true,
      clientX,
      clientY,
      button: message.button ?? 0,
      buttons: message.buttons ?? 0,
      shiftKey: message.shiftKey === true,
      ctrlKey: message.ctrlKey === true,
      altKey: message.altKey === true,
    }));
    const mouseEventType = message.event === 'down' ? 'mousedown'
      : message.event === 'up' ? 'mouseup'
        : 'mousemove';
    target.dispatchEvent(new MouseEvent(mouseEventType, {
      bubbles: true,
      cancelable: true,
      composed: true,
      clientX,
      clientY,
      button: message.button !== undefined ? Math.max(0, message.button) : 0,
      buttons: message.buttons ?? 0,
      shiftKey: message.shiftKey === true,
      ctrlKey: message.ctrlKey === true,
      altKey: message.altKey === true,
    }));
    if (message.event === 'move' && this.lastHoverTarget !== target) {
      this.lastHoverTarget = target;
      target.dispatchEvent(new PointerEvent('pointerover', {
        bubbles: true, cancelable: true, composed: true,
        pointerId: 1, pointerType: 'mouse', isPrimary: true,
        clientX, clientY, button: 0, buttons: 0,
      }));
      target.dispatchEvent(new MouseEvent('mouseover', {
        bubbles: true, cancelable: true, composed: true,
        clientX, clientY, button: 0, buttons: 0,
      }));
    }
    if (message.event === 'up' && message.button === 0) {
      target.dispatchEvent(new MouseEvent('click', {
        bubbles: true,
        cancelable: true,
        composed: true,
        clientX,
        clientY,
        button: 0,
        shiftKey: message.shiftKey === true,
        ctrlKey: message.ctrlKey === true,
        altKey: message.altKey === true,
      }));
    }
    scheduleDirectFallback();
  }

  async runMediaCommand(command: string, value?: number): Promise<{ fullscreenActive: boolean }> {
    if (command === 'exitFullscreen') {
      if (document.fullscreenElement) await document.exitFullscreen();
      return { fullscreenActive: Boolean(document.fullscreenElement) };
    }
    const video = this.isolation.activeVideo ?? this.isolation.selectVideo();
    if (!video) return { fullscreenActive: Boolean(document.fullscreenElement) };
    switch (command) {
      case 'playPause':
        if (video.paused) await video.play(); else video.pause();
        break;
      case 'play':
        await video.play();
        break;
      case 'pause':
        video.pause();
        break;
      case 'seekBy':
        video.currentTime = Math.min(video.duration || Number.MAX_SAFE_INTEGER,
          Math.max(0, video.currentTime + (Number.isFinite(value) ? value! : 0)));
        break;
      case 'volumeBy':
        video.volume = Math.min(1, Math.max(0, video.volume + (Number.isFinite(value) ? value! : 0)));
        break;
      case 'toggleMute':
        video.muted = !video.muted;
        break;
      case 'toggleFullscreen':
        if (this.isolation.active) break;
        if (document.fullscreenElement) await document.exitFullscreen();
        break;
    }
    return { fullscreenActive: Boolean(document.fullscreenElement) };
  }
}

export function showNotice(message: string, isError = false): void {
  const previous = document.getElementById('anime4k-native-notice');
  previous?.remove();
  const notice = document.createElement('div');
  notice.id = 'anime4k-native-notice';
  notice.textContent = message;
  Object.assign(notice.style, {
    position: 'fixed',
    top: '18px',
    left: '50%',
    transform: 'translateX(-50%)',
    zIndex: '2147483647',
    padding: '10px 16px',
    borderRadius: '8px',
    background: isError ? '#9b1c1c' : 'rgba(20, 20, 24, .94)',
    color: '#fff',
    font: '13px/1.4 system-ui, sans-serif',
    boxShadow: '0 4px 18px rgba(0,0,0,.35)',
    visibility: 'visible',
  });
  document.documentElement.appendChild(notice);
  setTimeout(() => notice.remove(), isError ? 8_000 : 3_000);
}
