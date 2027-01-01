import { errorMessage } from '../shared/error-message';
import {
  NativeHostUnavailableError,
  NativeMessagingClient,
} from '../native/client';
import {
  anime4kForceStopMessage,
  nativeMeasureFullscreenMessage,
  nativeMediaCommandEventMessage,
  nativePointerEventMessage,
  nativePrepareFullscreenMessage,
  nativeRestoreSessionMessage,
  nativeRestoreTitleMessage,
  nativeSessionEventMessage,
  nativeSetTitleNonceMessage,
} from '../shared/runtime-messages';
import type {
  NativePlaybackStateRequest,
  NativeStopRequest,
  NativeUpdateConfigurationRequest,
} from '../shared/runtime-messages';
import {
  type NativeConfiguration,
  isNativeConfiguration,
  type NativeEvent,
  type NativeRequest,
  type NativeStatusEvent,
} from '../native/protocol';
import { fireAndForget } from '../shared/async-serializer';
import { calculateVideoCaptureRegion } from '../shared/popup-geometry';
import {
  NATIVE_SESSION_VERSION,
  matchesExpectedNativeSession,
} from '../shared/native-session-recovery';
import { NativeSessionRecovery } from './native-session-recovery';
import {
  isNativePlaybackStateAuthorized,
  isNativeSessionControlAuthorized,
  type NativeSessionControlMessage,
} from '../shared/runtime-messages';
import {
  resolveFullscreenExitState,
  type FullscreenExitFrameResponse,
} from '../shared/fullscreen-exit';
import type { NativeFallbackRequest } from '../shared/native-fallback-request';
import {
  generateNonce,
  nativeRequestBase,
  sourceOrigin,
  topLevelOrigin,
} from '../background-helpers';
import { NativeSessionStore } from './session-store';
import { NativeBridge, type NativeHostConfiguration } from './native-bridge';
import type {
  NativeSessionRecord,
  PopupMeasurement,
  PreparedVideo,
} from '../background-types';
import { getSettings } from '../utils/settings';
import { log } from '../utils/logger';

type SessionScopedNativeEvent = NativeEvent & { sessionId: string };

interface TitleNonceReply {
  ok?: boolean;
  originalTitle?: string;
}

function asObjectReply<T>(value: unknown): T | null {
  return value !== null && typeof value === 'object' ? (value as T) : null;
}

interface NativeFallbackStartResult {
  ok: boolean;
  status: 'started' | 'unavailable' | 'denied';
  message?: string;
  sessionId?: string;
}

type NativeEventHandler = (event: NativeEvent, client: NativeMessagingClient) => Promise<void>;

interface SessionDependencies {
  sendToFrame<T = unknown>(tabId: number, frameId: number, message: unknown): Promise<T>;
  requestOriginConsent(tabId: number, origin: string): Promise<boolean>;
  isExtensionEnabled(): Promise<boolean>;
  serialized<T>(operation: () => Promise<T>): Promise<T>;
  bridge?: NativeBridge;
}

const CAPTURE_MEASURE_ATTEMPTS = 6;
const CAPTURE_MEASURE_INTERVAL_MS = 50;
const CAPTURE_STABLE_SAMPLES = 3;

export class NativeSession {
  readonly store: NativeSessionStore;
  readonly bridge: NativeBridge;
  private readonly onNativeEvent: NativeEventHandler = (event, client) => this.routeNativeEvent(event, client).catch(error => {
    log.warn('[NativeSession] host event handling failed:', error);
  });
  private fullscreenExitSessionId: string | null = null;
  private readonly playbackRequestIds = new Set<string>();
  private readonly pointerQueues = new Map<string, {
    inFlight: boolean;
    pending: { tabId: number; frameId: number; message: unknown } | null;
    timer: ReturnType<typeof setTimeout> | null;
  }>();
  private deps: SessionDependencies;
  private readonly recovery: NativeSessionRecovery;

  constructor(deps: SessionDependencies) {
    this.store = new NativeSessionStore();
    this.bridge = deps.bridge ?? new NativeBridge();
    this.deps = deps;
    this.recovery = new NativeSessionRecovery({
      store: this.store,
      bridge: this.bridge,
      isExtensionEnabled: () => this.deps.isExtensionEnabled(),
      onNativeEvent: this.onNativeEvent,
      stopNativeSession: (reason, notifyHost, restoreBrowser) => (restoreBrowser === undefined
        ? this.stopNativeSession(reason, notifyHost)
        : this.stopNativeSession(reason, notifyHost, restoreBrowser)),
    });
  }

  hasActiveSession(): boolean {
    return this.store.activeSession !== null;
  }

  isControlAuthorized(
    message: NativeSessionControlMessage,
    sender: chrome.runtime.MessageSender,
  ): boolean {
    const session = this.store.activeSession;
    return session !== null && isNativeSessionControlAuthorized(session, message, {
      tabId: sender.tab?.id,
      frameId: sender.frameId,
    });
  }

  isPlaybackStateAuthorized(
    message: NativeSessionControlMessage,
    sender: chrome.runtime.MessageSender,
  ): boolean {
    const session = this.store.activeSession;
    return session !== null && isNativePlaybackStateAuthorized(session, message, {
      tabId: sender.tab?.id,
      frameId: sender.frameId,
    });
  }

  private runSerialized<T>(operation: () => Promise<T>): Promise<T> {
    return this.deps.serialized(operation);
  }

  private runStopTask(promise: Promise<unknown>, label: string): void {
    fireAndForget(promise, 'NativeSession', label);
  }

  async claimEnhancement(
    videoId: string,
    sender: chrome.runtime.MessageSender,
  ): Promise<{ ok: boolean; message?: string }> {
    return this.runSerialized(() => this.doClaimEnhancement(videoId, sender));
  }

  private async doClaimEnhancement(
    videoId: string,
    sender: chrome.runtime.MessageSender,
  ): Promise<{ ok: boolean; message?: string }> {
    if (!await this.deps.isExtensionEnabled()) {
      return { ok: false, message: 'AniWebScale is disabled.' };
    }
    const tabId = sender.tab?.id;
    const frameId = sender.frameId ?? 0;
    if (tabId === undefined || videoId.length === 0 || videoId.length > 128) {
      return { ok: false, message: 'The AniWebScale activation claim was invalid.' };
    }

    const next = { tabId, frameId, videoId };
    const previous = await this.store.loadActiveEnhancement();
    if (previous && (previous.tabId !== tabId || previous.frameId !== frameId || previous.videoId !== videoId)) {
      if (this.store.activeSession?.tabId === previous.tabId && this.store.activeSession.frameId === previous.frameId
          && this.store.activeSession.videoId === previous.videoId) {
        await this.stopNativeSession('Another video was selected.', true);
      } else {
        await this.deps.sendToFrame(previous.tabId, previous.frameId,
          anime4kForceStopMessage(previous.videoId)).catch(error => { log.debug('[NativeSession] Force-stop message failed', error); });
      }
    }
    await this.store.persistActiveEnhancement(next);
    return { ok: true };
  }

  async releaseEnhancement(videoId: string, sender: chrome.runtime.MessageSender): Promise<void> {
    await this.runSerialized(async () => {
      const current = await this.store.loadActiveEnhancement();
      if (current && current.tabId === sender.tab?.id && current.frameId === (sender.frameId ?? 0)
          && current.videoId === videoId) {
        await this.store.persistActiveEnhancement(null);
      }
    });
  }

  async startNativeFallback(
    request: NativeFallbackRequest,
    sender: chrome.runtime.MessageSender,
  ): Promise<NativeFallbackStartResult> {
    return this.runSerialized(() => this.doStartNativeFallback(request, sender));
  }

  private async doStartNativeFallback(
    request: NativeFallbackRequest,
    sender: chrome.runtime.MessageSender,
  ): Promise<NativeFallbackStartResult> {
    const resolved = await this.resolveTrustedSender(request, sender);
    if (!resolved.ok) return resolved.result;
    const { tabId, frameId } = resolved;

    if (this.store.activeSession
        && this.store.activeSession.tabId === tabId
        && this.store.activeSession.frameId === frameId
        && this.store.activeSession.videoId === request.videoId) {
      await this.updateNativeConfiguration(request.configuration);
      return { ok: true, status: 'started', sessionId: this.store.activeSession.sessionId };
    }

    await this.stopNativeSession('A different video was selected.', true);

    let tab: chrome.tabs.Tab;
    try {
      tab = await chrome.tabs.get(tabId);
    } catch {
      return { ok: false, status: 'unavailable', message: 'The source tab is no longer available.' };
    }
    if (tab.windowId === undefined) {
      return { ok: false, status: 'unavailable', message: 'The source tab has no browser window.' };
    }

    const session = this.buildNativeSessionRecord({
      tabId,
      frameId,
      videoId: request.videoId,
      windowId: tab.windowId,
      configuration: request.configuration,
    });

    await this.store.persistSession(session);
    try {
      const prepared = await this.prepareDirectFullscreen(session);
      await this.store.persistSession(session);

      const captureRegion = await this.measureDirectFullscreenCapture(request, session);

      await this.store.persistSession(session);

      const client = await this.bridge.connectAndHandshake(this.onNativeEvent);
      const hostConfiguration = this.bridge.resolveHostConfiguration(session.configuration);
      const started = await client.request<NativeStatusEvent>(
        this.buildNativeStartRequest(session, hostConfiguration, prepared, captureRegion), 15_000);
      if (started.type !== 'status' || started.sessionId !== session.sessionId
          || (started.state !== 'starting' && started.state !== 'capturing')) {
        throw new Error(started.type === 'status' && started.message
          ? started.message
          : 'The native renderer did not start capture.');
      }

      session.phase = 'active';
      await this.store.persistSession(session);
      await this.sendSessionEvent(session, started);
      return { ok: true, status: 'started', sessionId: session.sessionId };
    } catch (error) {
      const unavailable = error instanceof NativeHostUnavailableError;
      const message = errorMessage(error);
      log.error('[NativeBridge] Failed to start the native renderer.', error);
      await this.stopNativeSession(message, true);
      return {
        ok: false,
        status: 'unavailable',
        message: unavailable
          ? 'AniWebScale Native Host is not installed. Install the Windows native package, then try again.'
          : message,
      };
    }
  }

  private async resolveTrustedSender(
    request: NativeFallbackRequest,
    sender: chrome.runtime.MessageSender,
  ): Promise<
    | { ok: true; tabId: number; frameId: number }
    | { ok: false; result: NativeFallbackStartResult }
  > {
    const tabId = sender.tab?.id;
    const frameId = sender.frameId ?? 0;
    const senderOrigin = sourceOrigin(sender);
    if (tabId === undefined || senderOrigin === null) {
      return { ok: false, result: { ok: false, status: 'denied', message: 'The native request did not come from a trusted HTTP(S) page origin.' } };
    }

    const activeEnhancement = await this.store.loadActiveEnhancement();
    if (!activeEnhancement
        || activeEnhancement.tabId !== tabId
        || activeEnhancement.frameId !== frameId
        || activeEnhancement.videoId !== request.videoId) {
      return { ok: false, result: { ok: false, status: 'denied', message: 'The native request did not belong to the active video.' } };
    }

    const consentOrigin = topLevelOrigin(sender) ?? senderOrigin;
    if (!await this.deps.requestOriginConsent(tabId, consentOrigin)) {
      return { ok: false, result: { ok: false, status: 'denied', message: 'Native capture was not allowed for this website.' } };
    }

    return { ok: true, tabId, frameId };
  }

  private async measureDirectFullscreenCapture(
    request: NativeFallbackRequest,
    session: NativeSessionRecord,
  ): Promise<ReturnType<typeof calculateVideoCaptureRegion> | undefined> {
    let captureMeasurement: PopupMeasurement | null = null;
    let previousLayout: string | null = null;
    let stableSamples = 0;
    for (let attempt = 0; attempt < CAPTURE_MEASURE_ATTEMPTS; attempt += 1) {
      if (attempt > 0) await new Promise<void>(resolve => setTimeout(resolve, CAPTURE_MEASURE_INTERVAL_MS));
      captureMeasurement = asObjectReply<PopupMeasurement>(await this.deps.sendToFrame(
        session.tabId, session.frameId,
        nativeMeasureFullscreenMessage({ sessionId: session.sessionId, videoId: session.videoId })).catch(error => { log.debug('[NativeSession] Fullscreen measurement failed', error); return null; }));
      const layout = captureMeasurement?.ok && captureMeasurement.videoRect
        ? JSON.stringify(captureMeasurement)
        : null;
      stableSamples = layout !== null && layout === previousLayout ? stableSamples + 1 : 1;
      previousLayout = layout;
      if (layout !== null && stableSamples >= CAPTURE_STABLE_SAMPLES) break;
    }
    if (!captureMeasurement?.ok || !captureMeasurement.videoRect) {
      throw new Error('Player fullscreen ended before native capture could start.');
    }
    return calculateVideoCaptureRegion({
      ...captureMeasurement.videoRect,
      viewportWidth: captureMeasurement.innerWidth ?? 0,
      viewportHeight: captureMeasurement.innerHeight ?? 0,
      devicePixelRatio: captureMeasurement.devicePixelRatio ?? request.videoRect.devicePixelRatio,
    });
  }

  private buildNativeSessionRecord(args: {
    tabId: number;
    frameId: number;
    videoId: string;
    windowId: number;
    configuration: NativeConfiguration;
  }): NativeSessionRecord {
    return {
      version: NATIVE_SESSION_VERSION,
      phase: 'preparing',
      sessionId: crypto.randomUUID(),
      nonce: generateNonce(),
      tabId: args.tabId,
      frameId: args.frameId,
      videoId: args.videoId,
      sourceWindowId: args.windowId,
      configuration: args.configuration,
    };
  }

  private buildNativeStartRequest(
    session: NativeSessionRecord,
    hostConfiguration: NativeHostConfiguration,
    prepared: PreparedVideo,
    captureRegion: ReturnType<typeof calculateVideoCaptureRegion> | undefined,
  ): NativeRequest {
    return {
      ...nativeRequestBase(),
      type: 'start',
      sessionId: session.sessionId,
      windowNonce: session.nonce,
      ...hostConfiguration,
      ...(prepared.targetWidth && prepared.targetHeight ? {
        targetWidth: prepared.targetWidth,
        targetHeight: prepared.targetHeight,
      } : {}),
      ...(captureRegion ? {
        captureX: captureRegion.x,
        captureY: captureRegion.y,
        captureWidth: captureRegion.width,
        captureHeight: captureRegion.height,
      } : {}),
    };
  }

  async updateNativeConfiguration(configuration: NativeConfiguration): Promise<void> {
    const session = this.store.activeSession;
    if (!session) throw new Error('No native session is active.');
    if (session.configuration.mode === configuration.mode
        && session.configuration.quality === configuration.quality
        ) return;
    const client = await this.bridge.connectAndHandshake(this.onNativeEvent);
    const hostConfiguration = this.bridge.resolveHostConfiguration(configuration);
    const status = await client.request<NativeStatusEvent>({
      ...nativeRequestBase(),
      type: 'updateConfiguration',
      sessionId: session.sessionId,
      ...hostConfiguration,
    });
    session.configuration = configuration;
    await this.store.persistSession(session);
    await this.sendSessionEvent(session, status);
  }

  async routeNativeEvent(event: NativeEvent, sourceClient: NativeMessagingClient): Promise<void> {
    if (sourceClient !== this.bridge.currentClient) return;
    const session = this.store.activeSession;

    if (event.type === 'pointer' || event.type === 'mediaCommand') {
      if (session && event.sessionId === session.sessionId) {
        const message = event.type === 'pointer'
          ? nativePointerEventMessage(event)
          : nativeMediaCommandEventMessage(event.command, event.value);
        if (event.type === 'mediaCommand' && event.command === 'exitFullscreen') {
          await this.exitNativeFullscreen(session, message);
        } else {
          const targets = session.frameId === 0
            ? [0]
            : [session.frameId, 0];
          const coalesce = event.type === 'pointer' && event.event === 'move';
          if (coalesce) {
            for (const frameId of targets) this.queuePointerMove(session.tabId, frameId, message);
          } else {
            for (const frameId of targets) this.clearPendingPointer(session.tabId, frameId);
            await Promise.all(targets.map(frameId => this.deps.sendToFrame(session.tabId, frameId, message).catch(error => { log.debug('[NativeSession] Broadcast message failed', error); })));
          }
        }
      }
      return;
    }

    if (event.type === 'metrics' && session && event.sessionId === session.sessionId) {
      await this.sendSessionEvent(session, event);
      return;
    }

    if (event.type === 'status' && session && event.sessionId === session.sessionId) {
      const requestId = event.requestId;
      if (!(typeof requestId === 'string' && this.playbackRequestIds.delete(requestId))) {
        await this.sendSessionEvent(session, event);
      }
      if (event.state === 'failed' || event.state === 'stopped') {
        this.runStopTask(this.runSerialized(() => this.stopNativeSession(event.message ?? event.state, false, true, session.sessionId)), 'stopping the session on host status');
      }
      return;
    }

    if (event.type === 'error') {
      if (session && (!event.sessionId || event.sessionId === session.sessionId)) {
        await this.sendSessionEvent(session, event);
        this.runStopTask(this.runSerialized(() => this.stopNativeSession(event.message, false, true, session.sessionId)), 'stopping the session on host error');
      }
      return;
    }

    if (event.type === 'stopped' && session && event.sessionId === session.sessionId) {
      await this.sendSessionEvent(session, event);
      this.runStopTask(this.runSerialized(() => this.stopNativeSession(event.reason, false, true, session.sessionId)), 'stopping the session on host stop');
    }
  }

  async exitNativeFullscreen(session: NativeSessionRecord, message: unknown): Promise<void> {
    if (this.fullscreenExitSessionId === session.sessionId) return;
    this.fullscreenExitSessionId = session.sessionId;
    try {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        if (this.store.activeSession?.sessionId !== session.sessionId) return;
        const topFrame = await this.deps.sendToFrame<FullscreenExitFrameResponse>(
          session.tabId,
          0,
          message,
        ).catch(error => { log.debug('[NativeSession] Fullscreen-exit frame query failed', error); return null; });
        const sourceFrame = session.frameId === 0
          ? topFrame
          : await this.deps.sendToFrame<FullscreenExitFrameResponse>(
            session.tabId,
            session.frameId,
            message,
          ).catch(error => { log.debug('[NativeSession] Fullscreen-exit frame query failed', error); return null; });
        const state = resolveFullscreenExitState(topFrame, sourceFrame);
        if (state === 'exited') {
          await this.runSerialized(() => this.stopNativeSession('Fullscreen exited.', true, true, session.sessionId));
          return;
        }
        if (attempt < 4) await new Promise<void>(resolve => setTimeout(resolve, 150));
      }
    } finally {
      if (this.fullscreenExitSessionId === session.sessionId) this.fullscreenExitSessionId = null;
    }
  }

  private pointerKey(tabId: number, frameId: number): string {
    return `${tabId}:${frameId}`;
  }

  private clearPendingPointer(tabId: number, frameId: number): void {
    const state = this.pointerQueues.get(this.pointerKey(tabId, frameId));
    if (state) {
      state.pending = null;
      if (state.timer !== null) {
        clearTimeout(state.timer);
        state.timer = null;
      }
    }
  }

  private flushPointerQueue(state: {
    inFlight: boolean;
    pending: { tabId: number; frameId: number; message: unknown } | null;
    timer: ReturnType<typeof setTimeout> | null;
  }): void {
    if (state.inFlight || !state.pending) return;
    state.inFlight = true;
    void (async () => {
      try {
        while (state.pending) {
          const { tabId: targetTab, frameId: targetFrame, message: next } = state.pending;
          state.pending = null;
          await this.deps.sendToFrame(targetTab, targetFrame, next)
            .catch(error => { log.debug('[NativeSession] Broadcast message failed', error); });
        }
      } finally {
        state.inFlight = false;
        if (state.pending && state.timer === null) {
          state.timer = setTimeout(() => {
            state.timer = null;
            this.flushPointerQueue(state);
          }, 16);
        }
      }
    })();
  }

  private queuePointerMove(tabId: number, frameId: number, message: unknown): void {
    const key = this.pointerKey(tabId, frameId);
    let state = this.pointerQueues.get(key);
    if (!state) {
      state = { inFlight: false, pending: null, timer: null };
      this.pointerQueues.set(key, state);
    }
    const immediate = !state.inFlight && state.timer === null && state.pending === null;
    state.pending = { tabId, frameId, message };
    if (immediate) {
      this.flushPointerQueue(state);
      return;
    }
    if (state.timer === null && !state.inFlight) {
      state.timer = setTimeout(() => {
        state.timer = null;
        this.flushPointerQueue(state);
      }, 16);
    }
  }

  private async sendSessionEvent(session: NativeSessionRecord, event: NativeEvent): Promise<void> {
    const scoped: SessionScopedNativeEvent = { ...event, sessionId: session.sessionId };
    await this.deps.sendToFrame(session.tabId, session.frameId,
      nativeSessionEventMessage(scoped)).catch(error => { log.debug('[NativeSession] Session event send failed', error); });
  }

  private async prepareDirectFullscreen(session: NativeSessionRecord): Promise<PreparedVideo> {
    const prepared = asObjectReply<PreparedVideo>(await this.deps.sendToFrame(session.tabId, session.frameId,
      nativePrepareFullscreenMessage({ sessionId: session.sessionId, nonce: session.nonce, videoId: session.videoId })));
    if (!prepared?.ok) throw new Error(prepared?.message ?? 'The selected video is not in player fullscreen.');
    if (session.frameId === 0) {
      session.originalTitle = prepared.originalTitle;
      return prepared;
    }
    const title = asObjectReply<TitleNonceReply>(await this.deps.sendToFrame(session.tabId, 0,
      nativeSetTitleNonceMessage({ sessionId: session.sessionId, nonce: session.nonce })));
    if (!title?.ok) throw new Error('The fullscreen browser window could not be marked for capture.');
    session.originalTitle = title.originalTitle;
    return prepared;
  }

  private async restoreContent(session: NativeSessionRecord): Promise<void> {
    const restoreSession = nativeRestoreSessionMessage({
      sessionId: session.sessionId,
      nonce: session.nonce,
      ...(session.originalTitle !== undefined ? { originalTitle: session.originalTitle } : {}),
    });
    await this.deps.sendToFrame(session.tabId, session.frameId, restoreSession).catch(error => { log.debug('[NativeSession] Restore-session message failed', error); });
    await this.deps.sendToFrame(session.tabId, 0, nativeRestoreTitleMessage({
      sessionId: session.sessionId,
      nonce: session.nonce,
      ...(session.originalTitle !== undefined ? { originalTitle: session.originalTitle } : {}),
    })).catch(error => { log.debug('[NativeSession] Restore-title message failed', error); });
  }

  async recoverPersistedSession(): Promise<void> {
    return this.recovery.recoverPersistedSession();
  }

  async stopNativeSession(
    _reason: string,
    notifyHost: boolean,
    restoreBrowser = true,
    expectedSessionId?: string,
  ): Promise<void> {
    const session = this.store.activeSession ?? await this.store.loadPersistedSession();
    if (!matchesExpectedNativeSession(session, expectedSessionId)) return;
    if (!session) {
      this.bridge.disconnect();
      return;
    }
    session.phase = 'stopping';
    await this.store.persistSession(session);
    if (notifyHost && this.bridge.currentClient?.connected) {
      try {
        await this.bridge.currentClient.request({
          ...nativeRequestBase(),
          type: 'stop',
          sessionId: session.sessionId,
        }, 3_000);
      } catch (error) {
        log.warn('[NativeBridge] Native stop acknowledgement was not received.', error);
      }
    }

    if (restoreBrowser) {
      await this.restoreContent(session);
    }
    this.bridge.disconnect();
    this.playbackRequestIds.clear();
    for (const state of this.pointerQueues.values()) state.pending = null;
    await this.store.persistSession(null);
    const currentEnhancement = await this.store.loadActiveEnhancement();
    if (currentEnhancement?.tabId === session.tabId
        && currentEnhancement.frameId === session.frameId
        && currentEnhancement.videoId === session.videoId) {
      await this.store.persistActiveEnhancement(null);
    }
  }

  sendPlaybackState(
    sessionId: string,
    playbackActive: boolean,
    mediaTime: number,
  ): Promise<void> {
    const current = this.bridge.currentClient;
    if (!current?.connected) return Promise.resolve();
    const base = nativeRequestBase();
    this.playbackRequestIds.add(base.requestId);
    current.post({
      ...base,
      type: 'status',
      sessionId,
      playbackActive,
      mediaTime,
    });
    return Promise.resolve();
  }

  async stopFromControlMessage(
    message: NativeStopRequest,
    sender: chrome.runtime.MessageSender,
  ): Promise<{ ok: boolean; message?: string }> {
    return this.runSerialized(async () => {
      if (!this.hasActiveSession()) return { ok: true };
      if (!this.isControlAuthorized(message, sender)) {
        return { ok: false, message: 'The native stop request did not belong to the active session.' };
      }
      await this.stopNativeSession('Stopped by the user.', true);
      return { ok: true };
    });
  }

  async updateConfigurationFromControlMessage(
    message: NativeUpdateConfigurationRequest,
    sender: chrome.runtime.MessageSender,
  ): Promise<void> {
    await this.runSerialized(async () => {
      if (!this.hasActiveSession() || !this.isControlAuthorized(message, sender)) {
        throw new Error('The native configuration update did not come from the active video.');
      }
      await this.updateNativeConfiguration(message.configuration);
    });
  }

  async playbackStateFromControlMessage(
    message: NativePlaybackStateRequest,
    sender: chrome.runtime.MessageSender,
  ): Promise<{ ok: boolean; message?: string }> {
    return this.runSerialized(async () => {
      const session = this.store.activeSession;
      if (!session || !this.isPlaybackStateAuthorized(message, sender)) {
        return { ok: false, message: 'Invalid native playback state.' };
      }
      await this.sendPlaybackState(session.sessionId, message.playbackActive, message.mediaTime);
      return { ok: true };
    });
  }

  async refreshStoredConfiguration(): Promise<boolean> {
    return this.runSerialized(async () => {
      if (!this.hasActiveSession()) return false;
      const configuration = await this.readStoredConfiguration();
      if (!configuration) return false;
      await this.updateNativeConfiguration(configuration);
      return true;
    });
  }

  private async readStoredConfiguration(): Promise<NativeConfiguration | null> {
    const settings = await getSettings();
    const configuration = {
      mode: settings.mode,
      quality: settings.quality,
    };
    return isNativeConfiguration(configuration) ? configuration : null;
  }

  async disableForSettings(): Promise<void> {
    await this.runSerialized(async () => {
      await this.stopNativeSession('AniWebScale was disabled.', true);
      await this.store.persistActiveEnhancement(null);
    });
  }

  async handleSourceTabChange(tabId: number, change: 'navigated' | 'closed'): Promise<void> {
    await this.runSerialized(async () => {
      const current = await this.store.loadActiveEnhancement();
      if (current?.tabId === tabId) await this.store.persistActiveEnhancement(null);
      const session = this.store.activeSession;
      if (session?.tabId === tabId) {
        const navigated = change === 'navigated';
        const reason = navigated ? 'The source tab navigated.' : 'The source tab was closed.';
        await this.stopNativeSession(reason, true, navigated, session.sessionId);
      }
    });
  }

  async handleWindowRemoved(windowId: number): Promise<void> {
    await this.runSerialized(async () => {
      const session = this.store.activeSession;
      const captureWindowId = session?.sourceWindowId;
      if (session && captureWindowId === windowId && session.phase !== 'stopping') {
        await this.stopNativeSession('The capture browser window was closed.', true, true, session.sessionId);
      }
    });
  }
}
