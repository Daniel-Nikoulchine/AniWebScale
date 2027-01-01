import { vi } from 'vitest';
import { FullscreenLayoutManager } from '../src/core/fullscreen-layout-manager';
import { fullscreenContext } from '../src/core/fullscreen-context';
import { createNativeSessionClient } from '../src/core/native-session-client';
import { OverlayManager } from '../src/core/overlay-manager';
import { Renderer, type RendererOptions } from '../src/core/renderer';
import { VideoEnhancer } from '../src/core/video-enhancer';
import type { Anime4KWebExtSettings } from '../src/types';
import { DEFAULT_SETTINGS } from '../src/utils/settings';

export interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(reason?: unknown): void;
}

export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

type Message = Record<string, unknown> & { type: string };

export class FakeVideo extends EventTarget {
  readonly HAVE_METADATA = 1;
  readyState = 1;
  videoWidth = 640;
  videoHeight = 360;
  isConnected = true;
  mediaKeys: unknown = null;
  paused = false;
  ended = false;
  currentTime = 1.5;
  width = 640;
  readonly dataset: Record<string, string> = {};
  private readonly attributes = new Map<string, string>();

  setAttribute(name: string, value: string): void { this.attributes.set(name, value); }
  removeAttribute(name: string): void { this.attributes.delete(name); }
  getAttribute(name: string): string | null { return this.attributes.get(name) ?? null; }
  hasAttribute(name: string): boolean { return this.attributes.has(name); }
  getBoundingClientRect() {
    return { x: 0, y: 0, left: 0, top: 0, width: this.width, height: this.width * 9 / 16 };
  }
  get element(): HTMLVideoElement { return this as unknown as HTMLVideoElement; }
}

export class FakeRenderer {
  destroyed = false;
  renderedCurrentSource = true;
  readonly updateConfiguration = vi.fn(
    async (_configuration: Parameters<Renderer['updateConfiguration']>[0]): Promise<void> => undefined,
  );
  readonly updateVideoSource = vi.fn(async (_video: HTMLVideoElement): Promise<void> => undefined);
  readonly destroy = vi.fn(() => { this.destroyed = true; });

  constructor(readonly options: RendererOptions) {}

  isDestroyed(): boolean { return this.destroyed; }
  hasRenderedCurrentSource(): boolean { return this.renderedCurrentSource; }
  fail(error: Error): void { this.options.onError?.(error); }
}

function createOverlay() {
  const canvas = { width: 0, height: 0 };
  return {
    isCanvasVisible: false,
    getCanvas: () => canvas,
    sizeCanvas(width: number, height: number) {
      if (canvas.width === width && canvas.height === height) return false;
      canvas.width = width;
      canvas.height = height;
      return true;
    },
    canvasSize: () => ({ ...canvas }),
    showCanvas() { this.isCanvasVisible = true; },
    hideCanvas() { this.isCanvasVisible = false; },
    setStats: vi.fn(),
    destroy: vi.fn(),
    detach: vi.fn(),
    reattach: vi.fn(),
  };
}

export function createEnhancerEnvironment(platform = 'Win32') {
  vi.useFakeTimers();
  const messages: Message[] = [];
  const responders = new Map<string, (message: Message) => unknown>();
  let sessionCount = 0;
  let stored: Anime4KWebExtSettings = { ...DEFAULT_SETTINGS };
  const fullscreenVideos = new Set<HTMLVideoElement>();

  const sendMessage = vi.fn(async (raw: unknown): Promise<unknown> => {
    const message = raw as Message;
    messages.push(message);
    const responder = responders.get(message.type);
    if (responder) return responder(message);
    if (message.type === 'NATIVE_FALLBACK_REQUEST') {
      sessionCount += 1;
      return { ok: true, status: 'started', sessionId: `session-${sessionCount}` };
    }
    return { ok: true };
  });
  const page = Object.assign(new EventTarget(), {
    devicePixelRatio: 1,
    screen: { width: 1920, height: 1080 },
    setTimeout: (callback: () => void, delay?: number) => setTimeout(callback, delay),
    clearTimeout: (timer?: number) => { clearTimeout(timer); },
    setInterval: (callback: () => void, delay?: number) => setInterval(callback, delay),
    clearInterval: (timer?: number) => { clearInterval(timer); },
  });
  vi.stubGlobal('window', page);
  vi.stubGlobal('document', Object.assign(new EventTarget(), {
    hidden: false,
    documentElement: { hasAttribute: () => false },
  }));
  vi.stubGlobal('navigator', { gpu: {}, platform });
  vi.stubGlobal('location', { hostname: 'example.com' });
  vi.stubGlobal('chrome', {
    runtime: { sendMessage },
    storage: { local: { get: async () => ({ ...stored }) } },
  });
  vi.stubGlobal('ResizeObserver', class {
    observe(): void { return undefined; }
    disconnect(): void { return undefined; }
  });

  const renderers: FakeRenderer[] = [];
  const createRenderer = vi.spyOn(Renderer, 'create').mockImplementation(async options => {
    const renderer = new FakeRenderer(options);
    renderers.push(renderer);
    return renderer as unknown as Renderer;
  });
  const layout = {
    enter: vi.spyOn(FullscreenLayoutManager.prototype, 'enter').mockReturnValue(undefined),
    exit: vi.spyOn(FullscreenLayoutManager.prototype, 'exit').mockReturnValue(undefined),
  };
  vi.spyOn(fullscreenContext, 'preferredVideo').mockImplementation(() => [...fullscreenVideos].at(-1) ?? null);
  vi.spyOn(fullscreenContext, 'hasContext').mockImplementation(video => fullscreenVideos.has(video));
  vi.spyOn(fullscreenContext, 'hasPlayerSignal').mockImplementation(video => fullscreenVideos.has(video));

  const enhancers: VideoEnhancer[] = [];

  return {
    messages,
    renderers,
    createRenderer,
    layout,
    sent: (type: string) => messages.filter(message => message.type === type),
    respond: (type: string, responder: (message: Message) => unknown) => { responders.set(type, responder); },
    respondByDefault: (type: string) => { responders.delete(type); },
    store: (settings: Partial<Anime4KWebExtSettings>) => { stored = { ...DEFAULT_SETTINGS, ...settings }; },
    flush: () => vi.advanceTimersByTimeAsync(0),
    emitNative: (detail: Record<string, unknown>) => {
      page.dispatchEvent(new CustomEvent('anime4k-native-session', { detail }));
    },
    create(video = new FakeVideo()) {
      const overlay = createOverlay();
      vi.spyOn(OverlayManager, 'create').mockReturnValueOnce(overlay as unknown as OverlayManager);
      const enhancer = VideoEnhancer.create(video.element, createNativeSessionClient());
      enhancers.push(enhancer);
      return { enhancer, video, overlay };
    },
    enterFullscreen: (video: FakeVideo) => {
      fullscreenVideos.add(video.element);
      document.dispatchEvent(new Event('fullscreenchange'));
    },
    leaveFullscreen: (video: FakeVideo) => {
      fullscreenVideos.delete(video.element);
      document.dispatchEvent(new Event('fullscreenchange'));
    },
    replaceFullscreenVideo: (previous: FakeVideo, next: FakeVideo) => {
      fullscreenVideos.delete(previous.element);
      fullscreenVideos.add(next.element);
    },
    async dispose() {
      for (const enhancer of enhancers) enhancer.destroy();
      await vi.advanceTimersByTimeAsync(0);
      vi.useRealTimers();
      vi.unstubAllGlobals();
    },
  };
}

export type EnhancerEnvironment = ReturnType<typeof createEnhancerEnvironment>;
