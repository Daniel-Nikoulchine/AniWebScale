import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ANIME4K_APPLIED_ATTR, ANIME4K_FULLSCREEN_AUTO_ATTR } from '../src/constants';
import { injectE2EOverloadStats } from '../src/core/e2e-adapter';
import type { Renderer } from '../src/core/renderer';
import { shouldMarkAutoFullscreen, type VideoEnhancer } from '../src/core/video-enhancer';
import type { Anime4KWebExtSettings, RenderStats } from '../src/types';
import { DEFAULT_SETTINGS } from '../src/utils/settings';
import {
  createEnhancerEnvironment,
  deferred,
  FakeRenderer,
  FakeVideo,
  type EnhancerEnvironment,
} from './enhancer-harness';

function settings(overrides: Partial<Anime4KWebExtSettings> = {}): Anime4KWebExtSettings {
  return { ...DEFAULT_SETTINGS, ...overrides };
}

const WEBGPU = settings({ backend: 'webgpu' });
const NATIVE = settings({ backend: 'native' });
const REALESRGAN = settings({ backend: 'webgpu', mode: 'REALESRGAN', realesrganCapHeight: 480 });

function overloadStats(nativePct = 0): RenderStats {
  return {
    fps: 24,
    renderMs: 60,
    droppedFrames: 0,
    warning: true,
    realesrgan: {
      readbackMs: 5, inferMs: 50, composeMs: 2, runnerPct: 100 - nativePct, gpuComposePct: 0, nativePct,
      count: 12, enhancedFps: 10,
    },
    frameBudgetMs: 1000 / 24,
  };
}

describe('shouldMarkAutoFullscreen', () => {
  it('requires an enabled processing mode', () => {
    expect(shouldMarkAutoFullscreen(null)).toBe(false);
    expect(shouldMarkAutoFullscreen(settings({ mode: 'A' }))).toBe(true);
    expect(shouldMarkAutoFullscreen(settings({ mode: 'OFF' }))).toBe(false);
  });
});

describe('VideoEnhancer lifecycle', () => {
  let env: EnhancerEnvironment;

  beforeEach(() => { env = createEnhancerEnvironment(); });
  afterEach(() => env.dispose());

  const presentation = (enhancer: VideoEnhancer) => enhancer.getDiagnostics().presentation;

  async function startWebGPU(initial = WEBGPU) {
    env.store(initial);
    const created = env.create();
    env.enterFullscreen(created.video);
    await vi.waitFor(() => expect(created.video.hasAttribute(ANIME4K_APPLIED_ATTR)).toBe(true));
    return { ...created, renderer: env.renderers[0]! };
  }

  async function startWithPendingRenderer() {
    env.store(WEBGPU);
    const creation = deferred<Renderer>();
    env.createRenderer.mockImplementationOnce(() => creation.promise);
    const created = env.create();
    env.enterFullscreen(created.video);
    await vi.waitFor(() => expect(env.createRenderer).toHaveBeenCalledOnce());
    const renderer = new FakeRenderer(env.createRenderer.mock.calls[0]![0]);
    return { ...created, renderer, finish: () => creation.resolve(renderer as unknown as Renderer) };
  }

  async function startWithPendingNative() {
    env.store(NATIVE);
    const response = deferred<unknown>();
    env.respond('NATIVE_FALLBACK_REQUEST', () => response.promise);
    const created = env.create();
    env.enterFullscreen(created.video);
    await vi.waitFor(() => expect(env.sent('NATIVE_FALLBACK_REQUEST')).toHaveLength(1));
    return { ...created, response };
  }

  describe('starting', () => {
    it('destroys a renderer that finishes creating after destroy', async () => {
      const { enhancer, video, overlay, renderer, finish } = await startWithPendingRenderer();

      enhancer.destroy();
      renderer.options.onFirstFrameRendered?.(video.element);
      renderer.options.onStats?.(overloadStats());
      finish();
      await env.flush();

      expect(renderer.destroyed).toBe(true);
      expect(presentation(enhancer)).toBe('idle');
      expect(overlay.isCanvasVisible).toBe(false);
      expect(enhancer.getDiagnostics().fps).toBeNull();
      expect(video.hasAttribute(ANIME4K_APPLIED_ATTR)).toBe(false);
    });

    it('leaves the fullscreen layout at once when fullscreen ends during the start', async () => {
      const { enhancer, video, renderer, finish } = await startWithPendingRenderer();
      env.layout.exit.mockClear();

      env.leaveFullscreen(video);
      await env.flush();

      expect(env.layout.exit).toHaveBeenCalled();
      expect(presentation(enhancer)).toBe('idle');

      finish();
      await env.flush();
      expect(renderer.destroyed).toBe(true);
      expect(presentation(enhancer)).toBe('idle');
    });

    it('starts again when fullscreen is re-entered before the abandoned start finishes', async () => {
      const { enhancer, video, renderer, finish } = await startWithPendingRenderer();
      env.leaveFullscreen(video);
      await env.flush();
      env.enterFullscreen(video);
      await env.flush();

      finish();
      await vi.waitFor(() => expect(presentation(enhancer)).toBe('webgpu'));

      expect(renderer.destroyed).toBe(true);
      expect(env.createRenderer).toHaveBeenCalledTimes(2);
    });

    it('stops a pending native start and its late session', async () => {
      const { enhancer, video, response } = await startWithPendingNative();

      await enhancer.stopEnhancement();
      response.resolve({ ok: true, status: 'started', sessionId: 'session-late' });
      await env.flush();

      expect(presentation(enhancer)).toBe('idle');
      expect(video.hasAttribute(ANIME4K_APPLIED_ATTR)).toBe(false);
      expect(env.sent('NATIVE_STOP').filter(message => message.sessionId === 'session-late')).toHaveLength(1);
      expect(env.sent('NATIVE_PLAYBACK_STATE')).toHaveLength(0);
    });

    it('keeps a pending native start when playback turns out to be protected', async () => {
      const { enhancer, video, response } = await startWithPendingNative();

      video.dispatchEvent(new Event('encrypted'));
      await env.flush();
      response.resolve({ ok: true, status: 'started', sessionId: 'session-1' });
      await vi.waitFor(() => expect(presentation(enhancer)).toBe('native-windows'));

      expect(env.sent('NATIVE_FALLBACK_REQUEST')).toHaveLength(1);
      expect(env.sent('NATIVE_STOP')).toHaveLength(0);
    });

    it('retargets a renderer that completes after the site replaces its video', async () => {
      const { enhancer, video, overlay, renderer, finish } = await startWithPendingRenderer();
      renderer.renderedCurrentSource = false;
      const replacement = new FakeVideo();
      env.replaceFullscreenVideo(video, replacement);

      await enhancer.reattach(replacement.element);
      finish();
      await vi.waitFor(() => expect(presentation(enhancer)).toBe('webgpu'));

      expect(renderer.updateVideoSource).toHaveBeenCalledWith(replacement.element);
      renderer.options.onFirstFrameRendered?.(video.element);
      expect(overlay.isCanvasVisible).toBe(false);
      renderer.options.onFirstFrameRendered?.(replacement.element);
      expect(overlay.isCanvasVisible).toBe(true);
      expect(replacement.hasAttribute(ANIME4K_APPLIED_ATTR)).toBe(true);
      expect(video.hasAttribute(ANIME4K_APPLIED_ATTR)).toBe(false);
    });

    it('leaves the fullscreen layout when no backend could be started', async () => {
      env.store(WEBGPU);
      env.createRenderer.mockRejectedValue(new Error('No WebGPU adapter was found.'));
      const { enhancer, video } = env.create();
      env.enterFullscreen(video);
      await vi.waitFor(() => expect(enhancer.getDiagnostics().lastError).toBe('No WebGPU adapter was found.'));

      expect(presentation(enhancer)).toBe('idle');
      expect(env.layout.enter).toHaveBeenCalled();
      expect(env.layout.exit.mock.invocationCallOrder.at(-1)!)
        .toBeGreaterThan(env.layout.enter.mock.invocationCallOrder.at(-1)!);
    });
  });

  describe('settings', () => {
    it('rolls back when a live renderer rejects a configuration', async () => {
      const { enhancer, overlay, renderer } = await startWebGPU();
      renderer.updateConfiguration.mockRejectedValueOnce(new Error('shader compile failed'));

      await expect(enhancer.updateSettings(settings({ backend: 'webgpu', mode: 'B' })))
        .rejects.toThrow('shader compile failed');

      expect(enhancer.getDiagnostics()).toMatchObject({ presentation: 'webgpu', mode: 'A' });
      expect(renderer.destroyed).toBe(false);
      expect(overlay.isCanvasVisible).toBe(true);
    });

    it('stops when the renderer was lost while applying a configuration', async () => {
      const { enhancer, video, overlay, renderer } = await startWebGPU();
      renderer.updateConfiguration.mockImplementationOnce(async () => {
        renderer.destroyed = true;
        throw new Error('history allocation failed');
      });

      await expect(enhancer.updateSettings(settings({ backend: 'webgpu', mode: 'B' })))
        .rejects.toThrow('history allocation failed');

      expect(presentation(enhancer)).toBe('idle');
      expect(overlay.isCanvasVisible).toBe(false);
      expect(video.hasAttribute(ANIME4K_APPLIED_ATTR)).toBe(false);
    });

    it('applies overlapping updates one after the other', async () => {
      const { enhancer, renderer } = await startWebGPU();
      const firstUpdate = deferred<void>();
      renderer.updateConfiguration.mockImplementationOnce(() => firstUpdate.promise);

      const first = enhancer.updateSettings(settings({ backend: 'webgpu', mode: 'B' }));
      const second = enhancer.updateSettings(settings({ backend: 'webgpu', mode: 'C' }));
      await env.flush();
      expect(renderer.updateConfiguration).toHaveBeenCalledOnce();

      firstUpdate.resolve();
      await Promise.all([first, second]);
      expect(renderer.updateConfiguration).toHaveBeenCalledTimes(2);
      expect(enhancer.getDiagnostics().mode).toBe('C');
    });
  });

  describe('fullscreen reconcile', () => {
    it('marks the video for auto fullscreen until it is destroyed', async () => {
      const { enhancer, video } = env.create();
      await env.flush();
      expect(video.getAttribute(ANIME4K_FULLSCREEN_AUTO_ATTR)).toBe('true');

      enhancer.destroy();
      expect(video.hasAttribute(ANIME4K_FULLSCREEN_AUTO_ATTR)).toBe(false);
    });

    it('does not stop a detached video waiting for its replacement', async () => {
      const { enhancer, video, renderer } = await startWebGPU();
      video.isConnected = false;
      env.leaveFullscreen(video);
      await vi.advanceTimersByTimeAsync(500);

      expect(presentation(enhancer)).toBe('webgpu');
      expect(renderer.destroyed).toBe(false);
    });

    it('cancels a scheduled start on explicit stop', async () => {
      const { enhancer, video } = env.create();
      await env.flush();
      env.enterFullscreen(video);
      await enhancer.stopEnhancement();
      await vi.advanceTimersByTimeAsync(500);

      expect(env.createRenderer).not.toHaveBeenCalled();
      expect(presentation(enhancer)).toBe('idle');
    });

    it('does not restart after protected capture was blocked until fullscreen ends', async () => {
      env.store(NATIVE);
      const { enhancer, video } = env.create();
      env.enterFullscreen(video);
      await vi.waitFor(() => expect(presentation(enhancer)).toBe('native-windows'));

      env.emitNative({ type: 'error', sessionId: 'session-1', code: 'protected_capture_blocked', message: 'blocked' });
      env.enterFullscreen(video);
      await vi.advanceTimersByTimeAsync(500);
      expect(env.sent('NATIVE_FALLBACK_REQUEST')).toHaveLength(1);

      env.leaveFullscreen(video);
      await vi.advanceTimersByTimeAsync(500);
      env.enterFullscreen(video);
      await vi.waitFor(() => expect(env.sent('NATIVE_FALLBACK_REQUEST')).toHaveLength(2));
    });

    it('starts a fresh native session after a back-forward cache restore', async () => {
      env.store(NATIVE);
      const { enhancer, video } = env.create();
      env.enterFullscreen(video);
      await vi.waitFor(() => expect(presentation(enhancer)).toBe('native-windows'));

      window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
      await vi.waitFor(() => expect(env.sent('NATIVE_FALLBACK_REQUEST')).toHaveLength(2));

      expect(env.sent('NATIVE_STOP')).toEqual([expect.objectContaining({ sessionId: 'session-1' })]);
    });
  });

  it('reacts to nothing after destroy', async () => {
    const { enhancer, video } = await startWebGPU();
    enhancer.destroy();
    await env.flush();
    const sentBefore = env.messages.length;

    env.enterFullscreen(video);
    video.dispatchEvent(new Event('encrypted'));
    window.dispatchEvent(new Event('resize'));
    await vi.advanceTimersByTimeAsync(10_000);

    expect(env.messages).toHaveLength(sentBefore);
    expect(env.renderers).toHaveLength(1);
  });

  describe('RealESRGAN statistics', () => {
    const lastCap = (renderer: FakeRenderer) =>
      (renderer.updateConfiguration.mock.calls.at(-1)![0].effects?.[0]?.params as
        { maxInferenceHeight?: number } | undefined)?.maxInferenceHeight;

    it('steps the live cap on sustained overload without touching the stored settings', async () => {
      const { enhancer, renderer } = await startWebGPU(REALESRGAN);
      renderer.options.onStats?.(overloadStats());
      await vi.waitFor(() => expect(renderer.updateConfiguration).toHaveBeenCalledOnce());

      expect(lastCap(renderer)).toBe(432);
      expect(enhancer.getDiagnostics().effectiveCap).toBe(432);

      renderer.options.onStats?.(overloadStats());
      await env.flush();
      expect(renderer.updateConfiguration).toHaveBeenCalledOnce();
    });

    it('toggles statistics without reconfiguring the renderer or resetting the cap', async () => {
      const { enhancer, renderer, overlay } = await startWebGPU(REALESRGAN);
      renderer.options.onStats?.(overloadStats());
      await vi.waitFor(() => expect(renderer.updateConfiguration).toHaveBeenCalledOnce());

      await enhancer.updateSettings({ ...REALESRGAN, statsEnabled: true });
      expect(overlay.setStats).toHaveBeenLastCalledWith(overloadStats());
      await enhancer.updateSettings({ ...REALESRGAN, statsEnabled: false });
      expect(overlay.setStats).toHaveBeenLastCalledWith(null);
      expect(renderer.updateConfiguration).toHaveBeenCalledOnce();
      expect(enhancer.getDiagnostics().effectiveCap).toBe(432);
    });

    it('reports the live Vulkan inference path with statistics hidden', async () => {
      const { enhancer, renderer } = await startWebGPU(REALESRGAN);
      renderer.options.onStats?.(overloadStats(100));
      await vi.waitFor(() => expect(renderer.updateConfiguration).toHaveBeenCalledOnce());

      expect(enhancer.getDiagnostics()).toEqual({
        presentation: 'webgpu', inference: 'native-vulkan', mode: 'REALESRGAN', quality: 'M',
        source: { width: 640, height: 360 }, output: { width: 640, height: 360 },
        effectiveCap: 432, fps: 24, lastError: null,
      });
    });

    it('drops a queued cap step after stop', async () => {
      const { enhancer, renderer } = await startWebGPU(REALESRGAN);
      renderer.options.onStats?.(overloadStats());
      await enhancer.stopEnhancement();
      await env.flush();
      expect(renderer.updateConfiguration).not.toHaveBeenCalled();
    });

    it('feeds one synthetic overload sample only in E2E builds', async () => {
      const { enhancer, renderer } = await startWebGPU(REALESRGAN);
      if (!__ANIME4K_E2E__) {
        expect(injectE2EOverloadStats(enhancer)).toBeNull();
        expect(renderer.updateConfiguration).not.toHaveBeenCalled();
        return;
      }
      expect(injectE2EOverloadStats(enhancer)).toBe(432);
      await vi.waitFor(() => expect(renderer.updateConfiguration).toHaveBeenCalledOnce());
    });
  });

  describe('first-frame watchdog', () => {
    async function startWithoutFirstFrame() {
      env.createRenderer.mockImplementationOnce(async options => {
        const renderer = new FakeRenderer(options);
        renderer.renderedCurrentSource = false;
        env.renderers.push(renderer);
        return renderer as unknown as Renderer;
      });
      return startWebGPU();
    }

    it('spares a paused video and restarts once it plays', async () => {
      const { video } = await startWithoutFirstFrame();
      video.paused = true;
      await vi.advanceTimersByTimeAsync(8000);
      expect(env.renderers).toHaveLength(1);

      video.paused = false;
      video.dispatchEvent(new Event('play'));
      await vi.advanceTimersByTimeAsync(8000);
      await vi.waitFor(() => expect(env.renderers).toHaveLength(2));
      expect(env.renderers[0]!.destroyed).toBe(true);
    });

    it('spares hidden tabs', async () => {
      await startWithoutFirstFrame();
      Object.assign(document, { hidden: true });
      await vi.advanceTimersByTimeAsync(20_000);
      expect(env.renderers).toHaveLength(1);
      expect(env.renderers[0]!.destroyed).toBe(false);
    });
  });
});
