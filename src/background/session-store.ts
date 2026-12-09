import type { ActiveEnhancementRecord, NativeSessionRecord } from '../background-types';
import {
  isNativeConfiguration,
} from '../native/protocol';
import { NATIVE_SESSION_VERSION } from '../shared/native-session-recovery';

const SESSION_STORAGE_KEY = 'anime4kNativeSessionV1';
const ACTIVE_ENHANCEMENT_KEY = 'anime4kActiveEnhancementV1';

export class NativeSessionStore {
  private session: NativeSessionRecord | null = null;
  private enhancement: ActiveEnhancementRecord | null = null;

  get activeSession(): NativeSessionRecord | null {
    return this.session;
  }

  async persistSession(session: NativeSessionRecord | null): Promise<void> {
    this.session = session;
    if (session) {
      await chrome.storage.local.set({ [SESSION_STORAGE_KEY]: session });
    } else {
      await chrome.storage.local.remove(SESSION_STORAGE_KEY);
    }
  }

  async loadPersistedSession(): Promise<NativeSessionRecord | null> {
    const stored = await chrome.storage.local.get(SESSION_STORAGE_KEY);
    const candidate = stored[SESSION_STORAGE_KEY] as Partial<NativeSessionRecord> | undefined;
    if (!candidate || candidate.version !== NATIVE_SESSION_VERSION || typeof candidate.tabId !== 'number') {
      return null;
    }
    const hasIdentity = (value: unknown): value is string =>
      typeof value === 'string' && value.length > 0;
    if (!hasIdentity(candidate.sessionId) || !hasIdentity(candidate.nonce)
      || !hasIdentity(candidate.videoId)
      || !Number.isInteger(candidate.frameId)) {
      return null;
    }
    if (!isNativeConfiguration(candidate.configuration)) return null;
    return candidate as NativeSessionRecord;
  }

  async loadActiveEnhancement(): Promise<ActiveEnhancementRecord | null> {
    if (this.enhancement) return this.enhancement;
    const stored = await chrome.storage.local.get(ACTIVE_ENHANCEMENT_KEY);
    const candidate = stored[ACTIVE_ENHANCEMENT_KEY] as Partial<ActiveEnhancementRecord> | undefined;
    if (!candidate || !Number.isInteger(candidate.tabId) || !Number.isInteger(candidate.frameId)
        || typeof candidate.videoId !== 'string' || candidate.videoId.length === 0) return null;
    this.enhancement = {
      tabId: candidate.tabId as number,
      frameId: candidate.frameId as number,
      videoId: candidate.videoId,
    };
    return this.enhancement;
  }

  async persistActiveEnhancement(record: ActiveEnhancementRecord | null): Promise<void> {
    this.enhancement = record;
    if (record) await chrome.storage.local.set({ [ACTIVE_ENHANCEMENT_KEY]: record });
    else await chrome.storage.local.remove(ACTIVE_ENHANCEMENT_KEY);
  }
}
