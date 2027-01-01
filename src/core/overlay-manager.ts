import type { RenderStats } from '../types';
import { fullscreenContainsVideo } from '../shared/fullscreen-video';
import { fullscreenContext } from './fullscreen-context';
import { choosePlayerSurface } from '../shared/player-surface';
import { EventScope } from '../shared/event-scope';
import {
  applyTemporaryProperty,
  restoreTemporaryStyles,
  type TemporaryInlineStyles,
} from '../shared/temporary-restyle';

const MIN_VIDEO_WIDTH = 240;
const MIN_VIDEO_HEIGHT = 135;
const MAJORITY_PCT = 50;

export function runnerLabelForStats(stats: { nativePct: number; runnerPct: number }): string {
  if (stats.nativePct >= MAJORITY_PCT) return 'native-gpu';
  return stats.runnerPct >= MAJORITY_PCT ? 'runner' : 'main';
}

export class OverlayManager {
  private video: HTMLVideoElement;
  private readonly host: HTMLDivElement;
  private readonly shadowRoot: ShadowRoot;
  private readonly statsPanel: HTMLDivElement;
  private readonly statsLine1: HTMLDivElement;
  private readonly statsLine2: HTMLDivElement;
  private canvas: HTMLCanvasElement | undefined;
  private canvasVisible = false;
  private opacitySnapshot: TemporaryInlineStyles = new Map();
  private opacityManaged = false;
  private destroyed = false;
  private positionUpdateFrame: number | null = null;
  private hostStyleValues = new Map<string, string>();
  private canvasStyleValues = new Map<string, string>();

  private readonly resizeObserver: ResizeObserver;
  private readonly mutationObserver: MutationObserver;
  private readonly updateBound = () => this.schedulePositionUpdate();
  private readonly fullscreenBound = () => this.handleFullscreenChange();
  private unsubscribeFullscreen!: () => void;
  private globalListenersAttached = false;
  private readonly videoEvents = new EventScope();
  private reconnectTimer: number | null = null;

  private static readonly HOST_MARKER = 'data-anime4k-overlay-host';
  private static readonly live = new Map<string, OverlayManager>();

  public static create(video: HTMLVideoElement): OverlayManager {
    const videoId = video.dataset.anime4kVideoId;
    if (videoId) OverlayManager.live.get(videoId)?.destroy();
    const manager = new OverlayManager(video);
    if (videoId) OverlayManager.live.set(videoId, manager);
    return manager;
  }

  private constructor(video: HTMLVideoElement) {
    this.video = video;
    this.host = document.createElement('div');
    this.host.setAttribute(OverlayManager.HOST_MARKER, video.dataset.anime4kVideoId ?? '');
    Object.assign(this.host.style, {
      position: 'absolute',
      pointerEvents: 'none',
      zIndex: '2147483646',
      display: 'none',
    });
    this.placeHost();

    this.shadowRoot = this.host.attachShadow({ mode: 'closed' });
    this.injectStyles();

    this.statsPanel = document.createElement('div');
    this.statsPanel.className = 'stats';
    this.statsPanel.hidden = true;
    this.statsLine1 = document.createElement('div');
    this.statsLine2 = document.createElement('div');
    this.statsLine2.style.marginTop = '3px';
    this.statsLine2.style.opacity = '0.85';
    this.statsPanel.append(this.statsLine1, this.statsLine2);
    this.shadowRoot.appendChild(this.statsPanel);

    this.resizeObserver = new ResizeObserver(this.updateBound);
    this.mutationObserver = new MutationObserver(this.updateBound);
    this.observeVideo();
    this.updatePosition();
  }

  private observeVideo(): void {
    this.resizeObserver.observe(this.video);
    this.mutationObserver.observe(this.video, {
      attributes: true,
      attributeFilter: ['style', 'class', 'hidden'],
    });
    this.videoEvents.on(this.video, 'play', this.updateBound, { passive: true });
    this.videoEvents.on(this.video, 'loadedmetadata', this.updateBound, { passive: true });
  }

  private unobserveVideo(): void {
    this.resizeObserver.disconnect();
    this.mutationObserver.disconnect();
    this.videoEvents.dispose();
    this.cancelPositionUpdate();
    this.clearReconnectTimer();
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer === null) return;
    if (typeof window !== 'undefined' && typeof window.clearTimeout === 'function') {
      window.clearTimeout(this.reconnectTimer);
    }
    this.reconnectTimer = null;
  }

  private attachGlobalListeners(): void {
    if (this.globalListenersAttached) return;
    this.globalListenersAttached = true;
    this.unsubscribeFullscreen = fullscreenContext.subscribe(this.fullscreenBound);
    window.addEventListener('resize', this.updateBound);
    window.addEventListener('scroll', this.updateBound, { capture: true, passive: true });
  }

  private detachGlobalListeners(): void {
    if (!this.globalListenersAttached) return;
    this.globalListenersAttached = false;
    window.removeEventListener('resize', this.updateBound);
    window.removeEventListener('scroll', this.updateBound, true);
    this.unsubscribeFullscreen();
  }

  private schedulePositionUpdate(): void {
    if (this.destroyed || this.positionUpdateFrame !== null || !this.hasContent) return;
    this.positionUpdateFrame = window.requestAnimationFrame(() => {
      this.positionUpdateFrame = null;
      this.updatePosition();
    });
  }

  private get hasContent(): boolean {
    return this.canvas !== undefined || !this.statsPanel.hidden;
  }

  private cancelPositionUpdate(): void {
    if (this.positionUpdateFrame === null) return;
    window.cancelAnimationFrame(this.positionUpdateFrame);
    this.positionUpdateFrame = null;
  }

  private writeStyles(
    element: HTMLElement,
    styles: Record<string, string>,
    cache: Map<string, string>,
  ): void {
    for (const [property, value] of Object.entries(styles)) {
      if (cache.get(property) === value) continue;
      cache.set(property, value);
      (element.style as unknown as Record<string, string>)[property] = value;
    }
  }

  private hideHost(): void {
    if (this.host.style.display !== 'none') this.host.style.display = 'none';
  }

  private updatePosition(): void {
    if (!this.hasContent) {
      this.hideHost();
      return;
    }
    if (this.destroyed || !this.video.isConnected) {
      this.hideHost();
      if (!this.destroyed && this.reconnectTimer === null && typeof window !== 'undefined'
        && typeof window.setTimeout === 'function') {
        this.reconnectTimer = window.setTimeout(() => {
          this.reconnectTimer = null;
          this.updatePosition();
        }, 1000);
      }
      return;
    }
    if (this.reconnectTimer !== null) {
      this.clearReconnectTimer();
    }

    const rect = this.video.getBoundingClientRect();
    const computed = getComputedStyle(this.video);
    const visible = rect.width >= MIN_VIDEO_WIDTH
      && rect.height >= MIN_VIDEO_HEIGHT
      && rect.bottom > 0
      && rect.right > 0
      && rect.top < window.innerHeight
      && rect.left < window.innerWidth
      && computed.display !== 'none'
      && computed.visibility !== 'hidden'
      && (this.canvasVisible || Number.parseFloat(computed.opacity || '1') > 0);
    const nextDisplay = visible ? 'block' : 'none';
    if (this.host.style.display !== nextDisplay) this.host.style.display = nextDisplay;
    if (!visible) return;

    this.hostStyleValues ??= new Map();
    this.canvasStyleValues ??= new Map();
    const parent = this.host.parentElement;
    const offsetParent = this.host.offsetParent;
    const relativeTo = offsetParent instanceof HTMLElement && offsetParent !== this.host
      ? offsetParent
      : parent && parent !== document.body ? parent : null;
    const parentRect = relativeTo
      ? relativeTo.getBoundingClientRect()
      : { top: -window.scrollY, left: -window.scrollX };
    const videoOffset = {
      top: this.video.offsetTop,
      left: this.video.offsetLeft,
      width: this.video.offsetWidth,
      height: this.video.offsetHeight,
    };
    const canvas = this.canvas;

    this.writeStyles(this.host, {
      top: `${rect.top - parentRect.top}px`,
      left: `${rect.left - parentRect.left}px`,
      width: `${rect.width}px`,
      height: `${rect.height}px`,
    }, this.hostStyleValues);

    if (canvas) {
      this.writeStyles(canvas, {
        position: 'absolute',
        top: `${videoOffset.top}px`,
        left: `${videoOffset.left}px`,
        width: `${videoOffset.width}px`,
        height: `${videoOffset.height}px`,
        transform: computed.transform,
        transformOrigin: computed.transformOrigin,
        objectFit: computed.objectFit,
        objectPosition: computed.objectPosition,
        zIndex: computed.zIndex,
        pointerEvents: 'none',
      }, this.canvasStyleValues);
    }
  }

  private placeHost(): void {
    const fullscreen = fullscreenContext.element;
    const surface = fullscreenContainsVideo(fullscreen, this.video)
      ? choosePlayerSurface(this.video, fullscreen)
      : document.body;
    const parent = surface === this.video ? this.video.parentElement : surface;
    if (parent && this.host.parentElement !== parent) parent.appendChild(this.host);
  }

  private handleFullscreenChange(): void {
    this.placeHost();
    this.updatePosition();
  }

  public getCanvas(): HTMLCanvasElement {
    if (!this.canvas) {
      this.canvas = document.createElement('canvas');
      this.canvas.setAttribute('aria-hidden', 'true');
      this.canvas.style.visibility = 'hidden';
    }
    return this.canvas;
  }

  public sizeCanvas(width: number, height: number): boolean {
    const canvas = this.getCanvas();
    if (canvas.width === width && canvas.height === height) return false;
    canvas.width = width;
    canvas.height = height;
    return true;
  }

  public canvasSize(): { width: number; height: number } {
    return { width: this.canvas?.width ?? 0, height: this.canvas?.height ?? 0 };
  }

  public get isCanvasVisible(): boolean {
    return this.canvasVisible;
  }

  public showCanvas(): void {
    this.attachGlobalListeners();
    this.placeHost();
    const canvas = this.getCanvas();
    if (canvas.parentNode !== this.video.parentNode) {
      this.video.parentNode?.insertBefore(canvas, this.video);
    }
    if (!this.canvasVisible) this.hideVideoForCanvas();
    canvas.style.visibility = 'visible';
    this.canvasVisible = true;
    this.updatePosition();
  }

  public hideCanvas(): void {
    if (this.canvasVisible) this.restoreVideoOpacity();
    this.canvas?.remove();
    this.canvas = undefined;
    this.canvasStyleValues?.clear();
    this.canvasVisible = false;
    this.setStats(null);
    this.hideHost();
    this.detachGlobalListeners();
  }

  public setStats(stats: RenderStats | null): void {
    if (!stats) {
      if (this.statsPanel.hidden && this.statsLine1.textContent === '' && this.statsLine2.textContent === '') return;
      this.statsPanel.hidden = true;
      this.statsLine1.textContent = '';
      this.statsLine2.textContent = '';
      if (!this.hasContent) {
        this.hideHost();
        this.detachGlobalListeners();
      }
      return;
    }
    this.attachGlobalListeners();
    if (stats.realesrgan) {
      const r = stats.realesrgan;
      const composePath = r.gpuComposePct >= MAJORITY_PCT ? 'gpu' : 'cpu';
      const worker = runnerLabelForStats(r);
      const precision = (r.precision ?? 'fp32').toUpperCase();
      const head = typeof r.enhancedFps === 'number' && typeof r.count === 'number'
        ? `${stats.fps.toFixed(1)} present / ${r.enhancedFps.toFixed(1)} enhance FPS  ${stats.renderMs.toFixed(1)} ms  ${stats.droppedFrames} dropped (${r.count} enhanced)`
        : `${stats.fps.toFixed(1)} FPS  ${stats.renderMs.toFixed(1)} ms  ${stats.droppedFrames} dropped`;
      this.statsLine1.textContent = head;
      this.statsLine2.textContent =
        `readback ${r.readbackMs.toFixed(1)}ms  infer ${r.inferMs.toFixed(1)}ms  ` +
        `compose ${r.composeMs.toFixed(1)}ms (${composePath}, ${worker}, ${precision})`;
    } else {
      this.statsLine1.textContent = `${stats.fps.toFixed(1)} FPS  ${stats.renderMs.toFixed(1)} ms  ${stats.droppedFrames} dropped`;
      this.statsLine2.textContent = '';
    }
    const revealed = this.statsPanel.hidden;
    this.statsPanel.hidden = false;
    if (revealed) this.updatePosition();
    this.statsPanel.classList.toggle('overloaded', stats.warning);
  }

  public detach(): void {
    this.unobserveVideo();
    this.detachGlobalListeners();
    this.setStats(null);
    this.host.style.display = 'none';
    this.host.remove();
    this.canvas?.remove();
    if (this.canvasVisible) this.restoreVideoOpacity();
  }

  public reattach(newVideo: HTMLVideoElement): void {
    if (this.destroyed) return;
    this.setStats(null);
    const wasVisible = this.canvasVisible;
    const canvasNeedsHome = Boolean(this.canvas) && (wasVisible || Boolean(this.canvas?.parentNode));
    if (wasVisible) this.restoreVideoOpacity();
    this.unobserveVideo();
    this.video = newVideo;
    this.video.dataset.anime4kVideoId = this.host.getAttribute(OverlayManager.HOST_MARKER) ?? '';
    this.placeHost();
    if (this.canvas && canvasNeedsHome) {
      newVideo.parentNode?.insertBefore(this.canvas, newVideo);
    }
    if (this.canvas && wasVisible) {
      this.canvas.style.visibility = 'hidden';
      this.canvasVisible = false;
    }
    this.observeVideo();
    this.attachGlobalListeners();
    this.updatePosition();
  }

  public destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.clearReconnectTimer();
    OverlayManager.live.delete(
      typeof this.host.getAttribute === 'function'
        ? this.host.getAttribute(OverlayManager.HOST_MARKER) ?? ''
        : '',
    );
    this.unobserveVideo();
    this.detachGlobalListeners();
    this.hideCanvas();
    this.host.remove();
  }

  private hideVideoForCanvas(): void {
    this.opacitySnapshot = applyTemporaryProperty(this.video, 'opacity', '0');
    this.opacityManaged = true;
  }

  private restoreVideoOpacity(): void {
    if (!this.opacityManaged) return;
    restoreTemporaryStyles(this.video, this.opacitySnapshot);
    this.opacityManaged = false;
  }

  private injectStyles(): void {
    const style = document.createElement('style');
    style.textContent = `
      :host { pointer-events: none; font-family: system-ui, sans-serif; }
      .stats {
        position: absolute;
        left: 12px;
        bottom: 12px;
        max-width: calc(100% - 24px);
        box-sizing: border-box;
        padding: 6px 9px;
        border-radius: 7px;
        background: rgba(8, 8, 10, .78);
        color: #fff;
        font: 500 11px/1.35 ui-monospace, monospace;
        font-variant-numeric: tabular-nums;
      }
      .stats.overloaded { color: #ffd17a; }
      [hidden] { display: none !important; }
    `;
    this.shadowRoot.appendChild(style);
  }
}

const NOTIFY_REPEAT_MS = 10_000;
let lastNotifyMessage = '';
let lastNotifyAt = 0;

export function showEnhancementNotification(message: string): void {
  if (typeof document === 'undefined' || !document.body) return;
  const now = Date.now();
  if (message === lastNotifyMessage && now - lastNotifyAt < NOTIFY_REPEAT_MS) return;
  lastNotifyMessage = message;
  lastNotifyAt = now;
  const notification = document.createElement('div');
  notification.textContent = `Anime4K: ${message}`;
  Object.assign(notification.style, {
    position: 'fixed',
    top: '20px',
    right: '20px',
    zIndex: '2147483647',
    maxWidth: '360px',
    padding: '12px 16px',
    borderRadius: '8px',
    background: '#2b2133',
    color: '#fff',
    boxShadow: '0 5px 24px rgba(0,0,0,.35)',
    font: '14px/1.45 system-ui, sans-serif',
  });
  document.body.appendChild(notification);
  window.setTimeout(() => notification.remove(), 8000);
}
