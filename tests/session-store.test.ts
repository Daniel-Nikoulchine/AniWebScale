import { afterEach, describe, expect, it, vi } from 'vitest';
import { NativeSessionStore } from '../src/background/session-store';
import { NATIVE_SESSION_VERSION } from '../src/shared/native-session-recovery';

function storageStub(initial: Record<string, unknown> = {}) {
  const data: Record<string, unknown> = { ...initial };
  return {
    data,
    get: vi.fn(async (key: string) => ({ [key]: data[key] })),
    set: vi.fn(async (record: Record<string, unknown>) => {
      Object.assign(data, record);
    }),
    remove: vi.fn(async (key: string) => {
      delete data[key];
    }),
  };
}

function installStorageStub(storage: ReturnType<typeof storageStub>) {
  vi.stubGlobal('chrome', { storage: { local: storage } });
}

function validRecord(): Record<string, unknown> {
  return {
    version: NATIVE_SESSION_VERSION,
    phase: 'preparing',
    sessionId: 'session-1',
    nonce: 'b'.repeat(32),
    tabId: 7,
    frameId: 0,
    videoId: 'video-1',
    configuration: { mode: 'A', quality: 'M' },
  };
}

describe('NativeSessionStore.loadPersistedSession identity validation', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('loads a complete record', async () => {
    const storage = storageStub({ anime4kNativeSessionV1: validRecord() });
    installStorageStub(storage);
    const loaded = await new NativeSessionStore().loadPersistedSession();
    expect(loaded?.sessionId).toBe('session-1');
    expect(loaded?.nonce).toBe('b'.repeat(32));
  });

  it.each([
    ['sessionId', { sessionId: undefined }],
    ['nonce', { nonce: '' }],
    ['videoId', { videoId: undefined }],
    ['frameId', { frameId: 1.5 }],
  ])('rejects a record with a corrupt %s', async (_field, override) => {
    const storage = storageStub({ anime4kNativeSessionV1: { ...validRecord(), ...override } });
    installStorageStub(storage);
    await expect(new NativeSessionStore().loadPersistedSession()).resolves.toBeNull();
  });

  it('rejects a record with a non-numeric tabId', async () => {
    const storage = storageStub({ anime4kNativeSessionV1: { ...validRecord(), tabId: '7' } });
    installStorageStub(storage);
    await expect(new NativeSessionStore().loadPersistedSession()).resolves.toBeNull();
  });

  it('skips storage writes when the session record did not change', async () => {
    const storage = storageStub({ anime4kNativeSessionV1: validRecord() });
    installStorageStub(storage);
    const store = new NativeSessionStore();
    const loaded = await store.loadPersistedSession();
    await store.persistSession(loaded);
    await store.persistSession(loaded);
    expect(storage.set).not.toHaveBeenCalled();
    expect(storage.remove).not.toHaveBeenCalled();
    loaded!.phase = 'active';
    await store.persistSession(loaded);
    await store.persistSession(loaded);
    expect(storage.set).toHaveBeenCalledOnce();
  });

  it('skips repeated active enhancement writes', async () => {
    const storage = storageStub({});
    installStorageStub(storage);
    const store = new NativeSessionStore();
    const record = { tabId: 1, frameId: 0, videoId: 'video-1' };
    await store.persistActiveEnhancement(record);
    await store.persistActiveEnhancement({ ...record });
    expect(storage.set).toHaveBeenCalledOnce();
  });

  it('retries the same record after a failed storage write', async () => {
    const storage = storageStub({ anime4kNativeSessionV1: validRecord() });
    installStorageStub(storage);
    const store = new NativeSessionStore();
    const loaded = (await store.loadPersistedSession())!;
    loaded.phase = 'active';
    storage.set.mockRejectedValueOnce(new Error('quota'));
    await expect(store.persistSession(loaded)).rejects.toThrow('quota');
    await store.persistSession(loaded);
    expect(storage.set).toHaveBeenCalledTimes(2);
  });

  it('keeps a session persisted while the initial load is pending', async () => {
    const storage = storageStub({});
    let finishRead = (_value: Record<string, unknown>): void => undefined;
    storage.get.mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve; }));
    installStorageStub(storage);
    const store = new NativeSessionStore();
    const loading = store.loadPersistedSession();
    const fresh = validRecord() as unknown as Parameters<typeof store.persistSession>[0];
    await store.persistSession(fresh);
    finishRead({});
    await expect(loading).resolves.toBe(fresh);
    expect(store.activeSession).toBe(fresh);
  });
});
