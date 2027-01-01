import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

function installHarness() {
  let resolveSettings!: (value: Record<string, unknown>) => void;
  const settings = new Promise<Record<string, unknown>>(resolve => {
    resolveSettings = resolve;
  });
  const storageGet = vi.fn(async () => settings);
  const setTimeout = vi.fn((_callback: () => void, _delay?: number) => 1);
  const clearTimeout = vi.fn();
  class FakeMutationObserver {
    public observe = vi.fn();
    public disconnect = vi.fn();
  }

  vi.stubGlobal('chrome', { storage: { local: { get: storageGet } } });
  vi.stubGlobal('MutationObserver', FakeMutationObserver);
  vi.stubGlobal('HTMLVideoElement', class {});
  vi.stubGlobal('NodeFilter', { SHOW_ELEMENT: 1 });
  vi.stubGlobal('document', {
    documentElement: {},
    querySelectorAll: vi.fn(() => []),
    createTreeWalker: vi.fn(() => ({ nextNode: () => null })),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
  vi.stubGlobal('window', {
    setTimeout,
    clearTimeout,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });

  return { resolveSettings, setTimeout, storageGet };
}

describe('video manager initialization', () => {
  beforeEach(() => vi.resetModules());
  afterEach(() => vi.unstubAllGlobals());

  it('coalesces concurrent initialization calls', async () => {
    const harness = installHarness();
    const manager = await import('../src/core/video-manager');

    const first = manager.initializeOnPage();
    const second = manager.initializeOnPage();
    expect(harness.storageGet).toHaveBeenCalledTimes(1);

    harness.resolveSettings({ extensionEnabled: true });
    await Promise.all([first, second]);

    expect(harness.setTimeout).toHaveBeenCalledTimes(1);
  });

  it('keeps scanning for players whose shadow root appears late', async () => {
    const harness = installHarness();
    const manager = await import('../src/core/video-manager');
    harness.resolveSettings({ extensionEnabled: true });
    await manager.initializeOnPage();
    for (let scan = 0; scan < 20; scan += 1) harness.setTimeout.mock.calls.at(-1)![0]();
    expect(harness.setTimeout).toHaveBeenCalledTimes(21);
    expect(harness.setTimeout.mock.calls.at(-1)![1]).toBe(6000);
  });

  it('resolves initialization instead of rejecting when settings fail', async () => {
    const harness = installHarness();
    const manager = await import('../src/core/video-manager');
    harness.storageGet.mockRejectedValueOnce(new Error('storage unavailable'));

    await expect(manager.initializeOnPage()).resolves.toBeUndefined();
  });

  it('automatically retries after a transient settings failure', async () => {
    const harness = installHarness();
    const manager = await import('../src/core/video-manager');
    harness.storageGet.mockRejectedValueOnce(new Error('storage unavailable'));
    const retryCallbacks: Array<() => void> = [];
    harness.setTimeout.mockImplementation((callback: () => void) => {
      retryCallbacks.push(callback);
      return 1;
    });
    harness.resolveSettings({ extensionEnabled: true });
    await manager.initializeOnPage();
    expect(retryCallbacks).toHaveLength(1);
    retryCallbacks[0]();
    await manager.initializeOnPage();
    expect(harness.storageGet).toHaveBeenCalledTimes(2);
    const documentListener = vi.mocked(document.addEventListener);
    expect(documentListener.mock.calls.some(([name]) => name === 'play')).toBe(true);
  });

  it('does not retry after the extension was disabled', async () => {
    const harness = installHarness();
    const manager = await import('../src/core/video-manager');
    harness.storageGet.mockRejectedValueOnce(new Error('storage unavailable'));
    const retryCallbacks: Array<() => void> = [];
    harness.setTimeout.mockImplementation((callback: () => void) => {
      retryCallbacks.push(callback);
      return 1;
    });
    await manager.initializeOnPage();
    expect(retryCallbacks).toHaveLength(1);
    harness.resolveSettings({ extensionEnabled: false });
    await expect(manager.reapplySettings()).resolves.toMatchObject({ status: 'NO_ACTION' });
    retryCallbacks[0]();
    await Promise.resolve();
    expect(harness.storageGet).toHaveBeenCalledTimes(2);
  });

  it('dissociates the video even when enhancer teardown throws', async () => {
    class FakeElement {}
    class FakeVideoElement extends FakeElement {
      hasAttribute = vi.fn(() => false);
      querySelectorAll = vi.fn(() => []);
    }
    vi.stubGlobal('Element', FakeElement);
    const mutationCallbacks: Array<(mutations: Array<{ removedNodes: unknown[]; addedNodes: unknown[] }>) => void> = [];
    class FakeMutationObserver {
      constructor(callback: (mutations: Array<{ removedNodes: unknown[]; addedNodes: unknown[] }>) => void) {
        mutationCallbacks.push(callback);
      }
      observe = vi.fn();
      disconnect = vi.fn();
    }

    const harness = installHarness();
    vi.stubGlobal('MutationObserver', FakeMutationObserver);
    vi.stubGlobal('HTMLVideoElement', FakeVideoElement);
    const manager = await import('../src/core/video-manager');
    const enhancerMap = manager;

    const video = new FakeVideoElement();
    const destroy = vi.fn(() => { throw new Error('teardown boom'); });
    enhancerMap.associateEnhancer(
      video as unknown as HTMLVideoElement,
      { destroy } as unknown as import('../src/core/video-enhancer').VideoEnhancer,
    );

    const init = manager.initializeOnPage();
    harness.resolveSettings({ extensionEnabled: true });
    await init;
    expect(mutationCallbacks.length).toBeGreaterThan(0);

    expect(() => {
      for (const callback of mutationCallbacks) callback([{ removedNodes: [video], addedNodes: [] }]);
    }).toThrow('teardown boom');
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(enhancerMap.getEnhancer(video as unknown as HTMLVideoElement)).toBeUndefined();
  });
});
