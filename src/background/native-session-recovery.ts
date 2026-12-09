import type { NativeSessionRecord } from '../background-types';
import { nativeRequestBase } from '../background-helpers';
import type { NativeMessagingClient } from '../native/client';
import type { NativeEvent, NativeStatusEvent } from '../native/protocol';
import { selectRecoveredSessionTab } from '../shared/native-session-recovery';
import { log } from '../utils/logger';
import type { NativeBridge } from './native-bridge';
import type { NativeSessionStore } from './session-store';

interface NativeSessionRecoveryDeps {
  store: NativeSessionStore;
  bridge: NativeBridge;
  isExtensionEnabled: () => Promise<boolean>;
  onNativeEvent: (event: NativeEvent, client: NativeMessagingClient) => Promise<void>;
  stopNativeSession: (reason: string, notifyHost: boolean, restoreBrowser?: boolean) => Promise<void>;
}

export class NativeSessionRecovery {
  constructor(private readonly deps: NativeSessionRecoveryDeps) {}

  async recoverPersistedSession(): Promise<void> {
    const persisted = await this.deps.store.loadPersistedSession();
    if (!persisted) return;
    await this.deps.store.persistSession(persisted);
    if (!await this.deps.isExtensionEnabled()) {
      await this.deps.stopNativeSession('AniWebScale was disabled.', true);
      return;
    }

    const recoveredTab = await this.findRecoveredSessionTab(persisted);
    if (!recoveredTab || recoveredTab.id === undefined) {
      try {
        await this.deps.bridge.connectAndHandshake(this.deps.onNativeEvent);
      } catch (error) { log.debug('[NativeSession] Bridge handshake during recovery failed', error); }
      await this.deps.stopNativeSession('Could not recover the saved native capture window.', true, false);
      return;
    }
    persisted.tabId = recoveredTab.id;
    persisted.sourceWindowId = recoveredTab.windowId;
    await this.deps.store.persistSession(persisted);

    if (persisted.phase !== 'active') {
      try {
        await this.deps.bridge.connectAndHandshake(this.deps.onNativeEvent);
      } catch (error) { log.debug('[NativeSession] Bridge handshake during recovery failed', error); }
      await this.deps.stopNativeSession('Recovered an interrupted native startup.', true);
      return;
    }

    try {
      const client = await this.deps.bridge.connectAndHandshake(this.deps.onNativeEvent);
      const status = await client.request<NativeStatusEvent>({
        ...nativeRequestBase(),
        type: 'status',
        sessionId: persisted.sessionId,
      }, 5_000);
      if (status.type === 'status' && (status.state === 'starting' || status.state === 'capturing')) {
        return;
      }
    } catch (error) {
      log.warn('[NativeBridge] Could not reconnect to the saved native session.', error);
    }
    await this.deps.stopNativeSession('The saved native session is no longer running.', true);
  }

  private async findRecoveredSessionTab(session: NativeSessionRecord): Promise<chrome.tabs.Tab | null> {
    const [tabs, windows] = await Promise.all([chrome.tabs.query({}), chrome.windows.getAll()]);
    const windowTypes = new Map<number, string | undefined>();
    for (const window of windows) {
      if (window.id !== undefined) windowTypes.set(window.id, window.type);
    }
    const candidates = tabs
      .filter((tab): tab is chrome.tabs.Tab & { id: number; windowId: number } => (
        tab.id !== undefined && tab.windowId !== undefined
      ))
      .map(tab => ({
        tab,
        recovery: {
          id: tab.id,
          windowId: tab.windowId,
          title: tab.title,
          url: tab.url,
          windowType: windowTypes.get(tab.windowId),
        },
      }));
    const recovered = selectRecoveredSessionTab(
      candidates.map(candidate => candidate.recovery),
      session.nonce,
    );
    return recovered ? candidates.find(candidate => candidate.tab.id === recovered.id)?.tab ?? null : null;
  }
}
