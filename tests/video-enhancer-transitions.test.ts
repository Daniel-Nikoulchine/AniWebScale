import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ANIME4K_APPLIED_ATTR } from '../src/constants';
import { RendererGpuFaultError } from '../src/core/errors';
import type { Renderer } from '../src/core/renderer';
import type { VideoEnhancer } from '../src/core/video-enhancer';
import type { Anime4KWebExtSettings } from '../src/types';
import { DEFAULT_SETTINGS } from '../src/utils/settings';
import {
  createEnhancerEnvironment,
  deferred,
  FakeRenderer,
  FakeVideo,
  type EnhancerEnvironment,
} from './enhancer-harness';

function settings(overrides: Partial<Anime4KWebExtSettings>): Anime4KWebExtSettings {
  return { ...DEFAULT_SETTINGS, ...overrides };
}

const NATIVE = settings({ backend: 'native' });
const AUTO = settings({ backend: 'auto' });

describe('VideoEnhancer transitions', () => {
  let env: EnhancerEnvironment;

  beforeEach(() => { env = createEnhancerEnvironment(); });
  afterEach(() => env.dispose());

  const presentation = (enhancer: VideoEnhancer) => enhancer.getDiagnostics().presentation;

  async function startActive(initial: Anime4KWebExtSettings, expected: 'webgpu' | 'native-windows') {
    env.store(initial);
    const created = env.create();
    env.enterFullscreen(created.video);
    await vi.waitFor(() => {
      expect(presentation(created.enhancer)).toBe(expected);
      expect(created.video.hasAttribute(ANIME4K_APPLIED_ATTR)).toBe(true);
    });
    return created;
  }

  describe('stopping an active native session', () => {
    it('stops the host session when processing is switched off', async () => {
      const { enhancer, video } = await startActive(NATIVE, 'native-windows');

      await enhancer.updateSettings(settings({ backend: 'native', mode: 'OFF' }));

      expect(env.sent('NATIVE_STOP')).toEqual([
        expect.objectContaining({ sessionId: 'session-1', videoId: enhancer.getVideoId() }),
      ]);
      expect(presentation(enhancer)).toBe('idle');
      expect(video.hasAttribute(ANIME4K_APPLIED_ATTR)).toBe(false);
    });

    it('stops the host session when the player leaves fullscreen', async () => {
      const { enhancer, video } = await startActive(NATIVE, 'native-windows');

      env.leaveFullscreen(video);
      await vi.waitFor(() => expect(presentation(enhancer)).toBe('idle'));

      expect(env.sent('NATIVE_STOP')).toEqual([expect.objectContaining({ sessionId: 'session-1' })]);
    });

    it('stops the host session when the enhancer is destroyed', async () => {
      const { enhancer } = await startActive(NATIVE, 'native-windows');

      enhancer.destroy();
      await env.flush();

      expect(env.sent('NATIVE_STOP')).toEqual([expect.objectContaining({ sessionId: 'session-1' })]);
      expect(presentation(enhancer)).toBe('idle');
    });

    it('stops the host session when stopped during a configuration update', async () => {
      const { enhancer } = await startActive(NATIVE, 'native-windows');
      const response = deferred<unknown>();
      env.respond('NATIVE_UPDATE_CONFIGURATION', () => response.promise);

      const updating = enhancer.updateSettings(settings({ backend: 'native', mode: 'B' }));
      await vi.waitFor(() => expect(env.sent('NATIVE_UPDATE_CONFIGURATION')).toHaveLength(1));
      await enhancer.stopEnhancement();
      response.resolve({ ok: true });
      await updating;

      expect(env.sent('NATIVE_STOP')).toEqual([expect.objectContaining({ sessionId: 'session-1' })]);
      expect(presentation(enhancer)).toBe('idle');
    });
  });

  describe('updating an active native session', () => {
    it('keeps the running session when the update is rejected', async () => {
      const { enhancer } = await startActive(NATIVE, 'native-windows');
      env.respond('NATIVE_UPDATE_CONFIGURATION', () => ({ ok: false, message: 'unsupported mode' }));

      await expect(enhancer.updateSettings(settings({ backend: 'native', mode: 'B' })))
        .rejects.toThrow('unsupported mode');

      expect(enhancer.getDiagnostics()).toMatchObject({
        presentation: 'native-windows', mode: 'A', lastError: 'unsupported mode',
      });
    });

    it('ignores an encrypted event because the session already captures protected playback', async () => {
      const { enhancer, video } = await startActive(NATIVE, 'native-windows');
      const response = deferred<unknown>();
      env.respond('NATIVE_UPDATE_CONFIGURATION', () => response.promise);

      const updating = enhancer.updateSettings(settings({ backend: 'native', mode: 'B' }));
      await vi.waitFor(() => expect(env.sent('NATIVE_UPDATE_CONFIGURATION')).toHaveLength(1));
      video.dispatchEvent(new Event('encrypted'));
      await env.flush();
      response.resolve({ ok: true });
      await updating;

      expect(env.sent('NATIVE_FALLBACK_REQUEST')).toHaveLength(1);
      expect(enhancer.getDiagnostics()).toMatchObject({ presentation: 'native-windows', mode: 'B' });
    });

    it('stays idle when the session ends before the update is answered', async () => {
      const { enhancer, video } = await startActive(NATIVE, 'native-windows');
      const response = deferred<unknown>();
      env.respond('NATIVE_UPDATE_CONFIGURATION', () => response.promise);

      const updating = enhancer.updateSettings(settings({ backend: 'native', mode: 'B' }));
      await vi.waitFor(() => expect(env.sent('NATIVE_UPDATE_CONFIGURATION')).toHaveLength(1));
      env.emitNative({ type: 'error', sessionId: 'session-1', message: 'host exploded' });
      response.resolve({ ok: true });
      await updating;

      expect(enhancer.getDiagnostics()).toMatchObject({ presentation: 'idle', lastError: 'host exploded' });
      expect(video.hasAttribute(ANIME4K_APPLIED_ATTR)).toBe(false);
    });
  });

  describe('switching from native to WebGPU', () => {
    async function switchWithPendingRenderer() {
      const created = await startActive(NATIVE, 'native-windows');
      const creation = deferred<Renderer>();
      env.createRenderer.mockImplementationOnce(() => creation.promise);
      const switching = created.enhancer.updateSettings(AUTO);
      await vi.waitFor(() => expect(env.createRenderer).toHaveBeenCalledOnce());
      return { ...created, creation, switching };
    }

    it('completes when the old session reports its own stop', async () => {
      const { enhancer, creation, switching } = await switchWithPendingRenderer();
      const renderer = new FakeRenderer(env.createRenderer.mock.calls[0]![0]);

      env.emitNative({ type: 'stopped', sessionId: 'session-1' });
      expect(presentation(enhancer)).toBe('starting');
      creation.resolve(renderer as unknown as Renderer);
      await switching;

      expect(presentation(enhancer)).toBe('webgpu');
      expect(renderer.destroyed).toBe(false);
      expect(env.sent('NATIVE_STOP')).toEqual([expect.objectContaining({ sessionId: 'session-1' })]);
    });

    it('returns to native when playback turns out to be protected after the old session stopped', async () => {
      const { enhancer, video, creation, switching } = await switchWithPendingRenderer();
      const renderer = new FakeRenderer(env.createRenderer.mock.calls[0]![0]);

      env.emitNative({ type: 'stopped', sessionId: 'session-1' });
      video.dispatchEvent(new Event('encrypted'));
      await vi.waitFor(() => expect(presentation(enhancer)).toBe('native-windows'));
      creation.resolve(renderer as unknown as Renderer);
      await switching;

      expect(presentation(enhancer)).toBe('native-windows');
      expect(renderer.destroyed).toBe(true);
    });

    it('does not let a late stop of the old session tear down its replacement', async () => {
      const { enhancer, video } = await startActive(NATIVE, 'native-windows');
      const stop = deferred<unknown>();
      env.respond('NATIVE_STOP', () => stop.promise);
      const switching = enhancer.updateSettings(AUTO);
      await vi.waitFor(() => expect(env.sent('NATIVE_STOP')).toHaveLength(1));

      video.dispatchEvent(new Event('encrypted'));
      await vi.waitFor(() => expect(presentation(enhancer)).toBe('native-windows'));
      env.emitNative({ type: 'stopped', sessionId: 'session-1' });
      stop.resolve({ ok: true });
      await switching;

      expect(presentation(enhancer)).toBe('native-windows');
      expect(env.createRenderer).not.toHaveBeenCalled();
    });

    it('falls back to a new native session when WebGPU cannot start', async () => {
      const { enhancer, creation, switching } = await switchWithPendingRenderer();

      creation.reject(new Error('No WebGPU adapter was found.'));
      await switching;

      expect(presentation(enhancer)).toBe('native-windows');
      await enhancer.stopEnhancement();
      expect(env.sent('NATIVE_STOP').at(-1)).toMatchObject({ sessionId: 'session-2' });
    });

    it('discards the renderer when stopped while it is being created', async () => {
      const { enhancer, creation, switching } = await switchWithPendingRenderer();
      const renderer = new FakeRenderer(env.createRenderer.mock.calls[0]![0]);

      await enhancer.stopEnhancement();
      creation.resolve(renderer as unknown as Renderer);
      await switching;

      expect(renderer.destroyed).toBe(true);
      expect(presentation(enhancer)).toBe('idle');
    });
  });

  describe('renderer failures', () => {
    it('hands over to native while a settings update is still waiting for the renderer', async () => {
      const { enhancer } = await startActive(AUTO, 'webgpu');
      const renderer = env.renderers[0]!;
      const update = deferred<void>();
      renderer.updateConfiguration.mockImplementationOnce(() => update.promise);

      const updating = enhancer.updateSettings(settings({ backend: 'auto', mode: 'B' }));
      await vi.waitFor(() => expect(renderer.updateConfiguration).toHaveBeenCalledOnce());
      renderer.fail(new Error('device lost'));
      await vi.waitFor(() => expect(presentation(enhancer)).toBe('native-windows'));
      update.reject(new Error('Renderer was destroyed'));
      await updating;

      expect(enhancer.getDiagnostics()).toMatchObject({ presentation: 'native-windows', mode: 'B' });
      expect(env.sent('NATIVE_FALLBACK_REQUEST')).toEqual([
        expect.objectContaining({ configuration: expect.objectContaining({ mode: 'B' }) }),
      ]);
    });

    it('stops with the error when native fallback is not allowed', async () => {
      const { enhancer, video } = await startActive(settings({ backend: 'webgpu' }), 'webgpu');

      env.renderers[0]!.fail(new Error('device lost'));
      await vi.waitFor(() => expect(presentation(enhancer)).toBe('idle'));

      expect(env.renderers[0]!.destroyed).toBe(true);
      expect(env.sent('NATIVE_FALLBACK_REQUEST')).toHaveLength(0);
      expect(enhancer.getDiagnostics().lastError).toBe('device lost');
      expect(video.hasAttribute(ANIME4K_APPLIED_ATTR)).toBe(false);
    });

    it.each(['while running', 'while starting'])('stays off after a GPU fault %s until fullscreen ends', async phase => {
      const fault = new RendererGpuFaultError('WebGPU device was lost repeatedly');
      const forced = settings({ backend: 'webgpu' });
      if (phase === 'while starting') env.createRenderer.mockRejectedValueOnce(fault);
      env.store(forced);
      const { enhancer, video } = env.create();
      env.enterFullscreen(video);
      await vi.waitFor(() => expect(env.createRenderer).toHaveBeenCalledOnce());
      await env.flush();
      if (phase === 'while running') env.renderers[0]!.fail(fault);
      await vi.waitFor(() => expect(presentation(enhancer)).toBe('idle'));

      video.dispatchEvent(new Event('playing'));
      await vi.advanceTimersByTimeAsync(1000);
      expect(env.createRenderer).toHaveBeenCalledOnce();

      env.leaveFullscreen(video);
      await vi.advanceTimersByTimeAsync(1000);
      env.enterFullscreen(video);
      await vi.waitFor(() => expect(presentation(enhancer)).toBe('webgpu'));
    });

    it('ignores errors reported by a renderer that was already replaced', async () => {
      const { enhancer } = await startActive(AUTO, 'webgpu');
      await enhancer.updateSettings(NATIVE);
      expect(presentation(enhancer)).toBe('native-windows');

      env.renderers[0]!.fail(new Error('late failure'));
      await env.flush();

      expect(enhancer.getDiagnostics()).toMatchObject({ presentation: 'native-windows', lastError: null });
      expect(env.sent('NATIVE_FALLBACK_REQUEST')).toHaveLength(1);
    });
  });

  describe('first-frame watchdog', () => {
    it('restarts with the newest settings when an update is still in flight', async () => {
      env.createRenderer.mockImplementationOnce(async options => {
        const renderer = new FakeRenderer(options);
        renderer.renderedCurrentSource = false;
        env.renderers.push(renderer);
        return renderer as unknown as Renderer;
      });
      const { enhancer } = await startActive(AUTO, 'webgpu');
      const update = deferred<void>();
      env.renderers[0]!.updateConfiguration.mockImplementationOnce(() => update.promise);
      const updating = enhancer.updateSettings(settings({ backend: 'auto', mode: 'C' }));

      await vi.advanceTimersByTimeAsync(8000);
      await vi.waitFor(() => expect(env.renderers).toHaveLength(2));
      update.reject(new Error('Renderer was destroyed'));
      await updating;
      await env.flush();

      expect(enhancer.getDiagnostics()).toMatchObject({ presentation: 'webgpu', mode: 'C' });
    });
  });

  describe('competing enhancers', () => {
    it('stops the previous enhancer without releasing the claim of the next one', async () => {
      const first = await startActive(AUTO, 'webgpu');
      const second = env.create();

      env.enterFullscreen(second.video);
      await vi.waitFor(() => expect(presentation(second.enhancer)).toBe('webgpu'));

      expect(presentation(first.enhancer)).toBe('idle');
      expect(env.renderers[0]!.destroyed).toBe(true);
      expect(env.renderers[1]!.destroyed).toBe(false);
      expect(env.sent('ENHANCEMENT_RELEASE').map(message => message.videoId))
        .not.toContain(second.enhancer.getVideoId());
    });
  });

  describe('replacing the video element', () => {
    it('marks the replacement when the renderer hands over to native meanwhile', async () => {
      const { enhancer, video } = await startActive(AUTO, 'webgpu');
      const replacement = new FakeVideo();
      env.replaceFullscreenVideo(video, replacement);
      env.renderers[0]!.updateVideoSource.mockRejectedValueOnce(new Error('import failed'));

      enhancer.detach();
      await enhancer.reattach(replacement.element);

      expect(presentation(enhancer)).toBe('native-windows');
      expect(replacement.hasAttribute(ANIME4K_APPLIED_ATTR)).toBe(true);
      expect(video.hasAttribute(ANIME4K_APPLIED_ATTR)).toBe(false);
    });
  });
});
