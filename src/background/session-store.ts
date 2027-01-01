import type { ActiveEnhancementRecord, NativeSessionRecord } from '../background-types';
import {
  isNativeConfiguration,
} from '../native/protocol';
import { NATIVE_SESSION_VERSION } from '../shared/native-session-recovery';

const SESSION_STORAGE_KEY = 'anime4kNativeSessionV1';
const ACTIVE_ENHANCEMENT_KEY = 'anime4kActiveEnhancementV1';

export class NativeSessionStore {
  private session: NativeSessionRecord | null = null;
  private sessionLoaded = false;
  private sessionRevision = 0;
  private storedSessionKey: string | null | undefined = undefined;
  private enhancement: ActiveEnhancementRecord | null = null;
  private enhancementLoaded = false;
  private enhancementRevision = 0;
  private storedEnhancementKey: string | null | undefined = undefined;

  get activeSession(): NativeSessionRecord | null {
    return this.session;
  }

  async persistSession(session: NativeSessionRecord | null): Promise<void> {
    const key = session ? JSON.stringify(session) : null;
    this.session = session;
    this.sessionLoaded = true;
    if (this.storedSessionKey === key) return;
    this.storedSessionKey = undefined;
    const revision = ++this.sessionRevision;
    if (session) {
      await chrome.storage.local.set({ [SESSION_STORAGE_KEY]: session });
    } else {
      await chrome.storage.local.remove(SESSION_STORAGE_KEY);
    }
    if (revision === this.sessionRevision) this.storedSessionKey = key;
  }

  async loadPersistedSession(): Promise<NativeSessionRecord | null> {
    if (this.sessionLoaded) return this.session;
    const stored = await chrome.storage.local.get(SESSION_STORAGE_KEY);
    if (this.sessionLoaded) return this.session;
    this.sessionLoaded = true;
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
    if (!isNativeConfiguration(candidate.configuration)) {
      return null;
    }
    const session = candidate as NativeSessionRecord;
    this.session = session;
    this.storedSessionKey = JSON.stringify(session);
    return session;
  }

  async loadActiveEnhancement(): Promise<ActiveEnhancementRecord | null> {
    if (this.enhancementLoaded) return this.enhancement;
    const stored = await chrome.storage.local.get(ACTIVE_ENHANCEMENT_KEY);
    if (this.enhancementLoaded) return this.enhancement;
    this.enhancementLoaded = true;
    const candidate = stored[ACTIVE_ENHANCEMENT_KEY] as Partial<ActiveEnhancementRecord> | undefined;
    if (!candidate || !Number.isInteger(candidate.tabId) || !Number.isInteger(candidate.frameId)
        || typeof candidate.videoId !== 'string' || candidate.videoId.length === 0) {
      return null;
    }
    const enhancement: ActiveEnhancementRecord = {
      tabId: candidate.tabId as number,
      frameId: candidate.frameId as number,
      videoId: candidate.videoId,
    };
    this.enhancement = enhancement;
    this.storedEnhancementKey = JSON.stringify(enhancement);
    return enhancement;
  }

  async persistActiveEnhancement(record: ActiveEnhancementRecord | null): Promise<void> {
    const key = record ? JSON.stringify(record) : null;
    this.enhancement = record;
    this.enhancementLoaded = true;
    if (this.storedEnhancementKey === key) return;
    this.storedEnhancementKey = undefined;
    const revision = ++this.enhancementRevision;
    if (record) await chrome.storage.local.set({ [ACTIVE_ENHANCEMENT_KEY]: record });
    else await chrome.storage.local.remove(ACTIVE_ENHANCEMENT_KEY);
    if (revision === this.enhancementRevision) this.storedEnhancementKey = key;
  }
}
