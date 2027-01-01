// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installIframeSiteAccessProbe } from '../src/core/iframe-site-access';
import { getEnhancer, initializeOnPage, reapplySettings } from '../src/core/video-manager';

const create = vi.hoisted(() => vi.fn());
vi.mock('../src/core/video-enhancer', () => ({
  VideoEnhancer: {
    create(video: HTMLVideoElement) {
      create(video);
      return { getVideoElement: () => video, getVideoId: () => 'video', destroy: vi.fn() };
    },
  },
}));

const settings = { extensionEnabled: true };
const sendMessage = vi.fn(async () => ({ ok: true, outcome: 'pending' }));
const storageGet = vi.fn(async () => settings);

async function settle(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 20));
}

describe('page observers', () => {
  beforeEach(() => {
    settings.extensionEnabled = true;
    create.mockClear();
    vi.stubGlobal('chrome', { runtime: { sendMessage }, storage: { local: { get: storageGet } } });
  });

  afterEach(async () => {
    settings.extensionEnabled = false;
    await reapplySettings();
    document.body.replaceChildren();
    vi.unstubAllGlobals();
  });

  it('manages every video once when nested nodes arrive in one mutation batch', async () => {
    await initializeOnPage();
    const outer = document.createElement('div');
    document.body.append(outer);
    const inner = document.createElement('div');
    outer.append(inner);
    const first = document.createElement('video');
    inner.append(first);
    const second = document.createElement('video');
    document.body.append(second);
    await settle();

    expect(getEnhancer(first)).toBeDefined();
    expect(getEnhancer(second)).toBeDefined();
    expect(create).toHaveBeenCalledTimes(2);
  });

  it('finds a video in a shadow root attached after insertion', async () => {
    await initializeOnPage();
    const host = document.createElement('div');
    document.body.append(host);
    await settle();
    const video = document.createElement('video');
    host.attachShadow({ mode: 'open' }).append(video);

    await vi.waitFor(() => expect(getEnhancer(video)).toBeDefined(), { timeout: 2_000 });
  });

  it('reports a player revealed by a style change on its ancestor without re-reading settings', async () => {
    const wrapper = document.createElement('div');
    const iframe = document.createElement('iframe');
    iframe.setAttribute('src', 'https://player.example/embed');
    const size = { width: 0, height: 0 };
    iframe.getBoundingClientRect = () => ({ ...size }) as DOMRect;
    wrapper.append(iframe);
    document.body.append(wrapper);
    installIframeSiteAccessProbe();
    await settle();
    expect(sendMessage).not.toHaveBeenCalled();

    Object.assign(size, { width: 870, height: 490 });
    wrapper.className = 'open';
    await settle();
    expect(sendMessage).toHaveBeenCalledTimes(1);

    storageGet.mockClear();
    wrapper.className = 'playing';
    await settle();
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(storageGet).not.toHaveBeenCalled();
  });
});
