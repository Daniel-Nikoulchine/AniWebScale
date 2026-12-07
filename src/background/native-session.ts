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
  requiresLegacyPopupRestore,
  selectRecoveredSessionTab,
} from '../shared/session-recovery';
import {
  isNativePlaybackStateAuthorized,
  isNativeSessionControlAuthorized,
  isNativeSessionSenderAuthorized,
  type NativeSessionControlMessage,
} from '../shared/native-session-messages';
import {
  resolveFullscreenExitState,
  type FullscreenExitFrameResponse,
} from '../shared/fullscreen-exit';
import type { NativeFallbackRequest } from '../shared/native-fallback-request';
import {
  generateNonce,
  nativeConfigurationBody,
  nativeRequestBase,
  sourceOrigin,
  topLevelOrigin,
} from '../background-helpers';
import { NativeSessionStore } from './session-store';
import { NativeBridge } from './native-bridge';
import {
  NativeBridgeTransport,
  type NativeEventHandler,
  type NativeSessionTransport,
} from './native-session-transport';
import type {
  NativeSessionRecord,
  NativeStatusSnapshot,
  PopupMeasurement,
  PreparedVideo,
} from '../background-types';
import { getSettings } from '../utils/settings';

type SessionScopedNativeEvent = NativeEvent & { sessionId: string };

interface TitleNonceReply {
  ok?: boolean;
  originalTitle?: string;
}

function asObjectReply<T>(value: unknown): T | null {
  return value !== null && typeof value === 'object' ? (value as T) : null;
}

export interface NativeFallbackStartResult {
  ok: boolean;
  status: 'started' | 'unavailable' | 'denied';
  message?: string;
  sessionId?: string;
}

export interface SessionDependencies {
  sendToFrame<T = unknown>(tabId: number, frameId: number, message: unknown): Promise<T>;
  requestOriginConsent(tabId: number, origin: string): Promise<boolean>;
  isExtensionEnabled(): Promise<boolean>;
  serialized<T>(operation: () => Promise<T>): Promise<T>;
  createTransport?(onEvent: NativeEventHandler): NativeSessionTransport;
}

export class NativeSession {
  readonly store: NativeSessionStore;
  readonly bridge: NativeBridge;
  private readonly transport: NativeSessionTransport;
  private latestStatus: NativeStatusSnapshot = { active: false };
  private fullscreenExitSessionId: string | null = null;
  private readonly playbackRequestIds = new Set<string>();
  private deps: SessionDependencies;

  constructor(deps: SessionDependencies) {
    this.store = new NativeSessionStore();
    this.bridge = new NativeBridge();
    this.transport = (deps.createTransport ?? (onEvent => new NativeBridgeTransport(this.bridge, onEvent)))((event, client) => this.routeNativeEvent(event, client).catch(error => {
      console.warn('[NativeSession] host event handling failed:', error);
    }));
    this.deps = deps;
  }

  get status(): NativeStatusSnapshot {
    return this.latestStatus;
  }

  get activeSession(): NativeSessionRecord | null {
    return this.store.activeSession;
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

  isSenderAuthorized(sender: chrome.runtime.MessageSender): boolean {
    const session = this.store.activeSession;
    return session !== null && isNativeSessionSenderAuthorized(session, {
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
          anime4kForceStopMessage(previous.videoId)).catch(() => undefined);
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
    const { tabId, frameId, consentOrigin } = resolved;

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
      consentOrigin,
      sourceUrl: sender.url ?? tab.url ?? consentOrigin,
      topLevelUrl: tab.url ?? consentOrigin,
      windowId: tab.windowId,
      configuration: request.configuration,
    });

    await this.store.persistSession(session);
    try {
      const prepared = await this.prepareDirectFullscreen(session);
      await this.store.persistSession(session);

      const captureRegion = await this.measureDirectFullscreenCapture(request, session);

      session.intrinsicWidth = prepared.intrinsicWidth;
      session.intrinsicHeight = prepared.intrinsicHeight;
      session.captureWidth = captureRegion?.width ?? prepared.intrinsicWidth;
      session.captureHeight = captureRegion?.height ?? prepared.intrinsicHeight;
      session.targetWidth = prepared.targetWidth;
      session.targetHeight = prepared.targetHeight;
      await this.store.persistSession(session);

      const client = await this.transport.connect();
      this.bridge.assertSupportsConfiguration(session.configuration);
      const started = await client.request<NativeStatusEvent>(
        this.buildNativeStartRequest(session, prepared, captureRegion), 15_000);
      if (started.type !== 'status' || started.sessionId !== session.sessionId
          || (started.state !== 'starting' && started.state !== 'capturing')) {
        throw new Error(started.type === 'status' && started.message
          ? started.message
          : 'The native renderer did not start capture.');
      }

      session.phase = 'active';
      const scalingSummary = session.captureWidth && session.captureHeight
        && session.targetWidth && session.targetHeight
        ? `${session.captureWidth}×${session.captureHeight} → ${session.targetWidth}×${session.targetHeight}`
        : undefined;
      this.latestStatus = {
        active: true,
        sessionId: session.sessionId,
        state: started.state,
        message: [started.message, scalingSummary].filter(Boolean).join(' · '),
        configuration: session.configuration,
      };
      await this.store.persistSession(session);
      await this.sendSessionEvent(session, started);
      return { ok: true, status: 'started', sessionId: session.sessionId };
    } catch (error) {
      const unavailable = error instanceof NativeHostUnavailableError;
      const message = error instanceof Error ? error.message : String(error);
      console.error('[NativeBridge] Failed to start the native renderer.', error);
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
    | { ok: true; tabId: number; frameId: number; consentOrigin: string }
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

    return { ok: true, tabId, frameId, consentOrigin };
  }

  private async measureDirectFullscreenCapture(
    request: NativeFallbackRequest,
    session: NativeSessionRecord,
  ): Promise<ReturnType<typeof calculateVideoCaptureRegion> | undefined> {
    await new Promise<void>(resolve => setTimeout(resolve, 250));
    const captureMeasurement = asObjectReply<PopupMeasurement>(await this.deps.sendToFrame(
      session.tabId, session.frameId,
      nativeMeasureFullscreenMessage({ sessionId: session.sessionId, videoId: session.videoId })).catch(() => null));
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
    consentOrigin: string;
    sourceUrl: string;
    topLevelUrl: string;
    windowId: number;
    configuration: NativeConfiguration;
  }): NativeSessionRecord {
    return {
      version: NATIVE_SESSION_VERSION,
      captureKind: 'direct-fullscreen',
      phase: 'preparing',
      sessionId: crypto.randomUUID(),
      nonce: generateNonce(),
      tabId: args.tabId,
      frameId: args.frameId,
      videoId: args.videoId,
      origin: args.consentOrigin,
      sourceUrl: args.sourceUrl,
      topLevelUrl: args.topLevelUrl,
      sourceWindowId: args.windowId,
      configuration: args.configuration,
      output: 'auto',
      createdAt: Date.now(),
    };
  }

  private buildNativeStartRequest(
    session: NativeSessionRecord,
    prepared: PreparedVideo,
    captureRegion: ReturnType<typeof calculateVideoCaptureRegion> | undefined,
  ): NativeRequest {
    return {
      ...nativeRequestBase(),
      type: 'start',
      sessionId: session.sessionId,
      windowNonce: session.nonce,
      ...nativeConfigurationBody(session.configuration),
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
        && session.configuration.frameGenerationEnabled === configuration.frameGenerationEnabled) return;
    const client = await this.transport.connect();
    this.bridge.assertSupportsConfiguration(configuration);
    const status = await client.request<NativeStatusEvent>({
      ...nativeRequestBase(),
      type: 'updateConfiguration',
      sessionId: session.sessionId,
      ...nativeConfigurationBody(configuration),
    });
    session.configuration = configuration;
    this.latestStatus = { ...this.latestStatus, configuration };
    await this.store.persistSession(session);
    await this.sendSessionEvent(session, status);
  }

  async routeNativeEvent(event: NativeEvent, sourceClient: NativeMessagingClient): Promise<void> {
    if (sourceClient !== this.transport.currentClient) return;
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
          await Promise.all(targets.map(frameId => this.deps.sendToFrame(session.tabId, frameId, message).catch(() => undefined)));
        }
      }
      return;
    }

    if (event.type === 'metrics' && session && event.sessionId === session.sessionId) {
      this.latestStatus = {
        ...this.latestStatus,
        active: true,
        metrics: {
          fps: event.fps,
          frameTimeMs: event.frameTimeMs,
          droppedFrames: event.droppedFrames,
        },
      };
      await this.sendSessionEvent(session, event);
      return;
    }

    if (event.type === 'status' && session && event.sessionId === session.sessionId) {
      this.latestStatus = {
        ...this.latestStatus,
        active: event.state !== 'stopped' && event.state !== 'failed',
        state: event.state,
        message: event.message,
      };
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
        this.latestStatus = { ...this.latestStatus, state: 'failed', message: event.message };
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
        ).catch(() => null);
        const sourceFrame = session.frameId === 0
          ? topFrame
          : await this.deps.sendToFrame<FullscreenExitFrameResponse>(
            session.tabId,
            session.frameId,
            message,
          ).catch(() => null);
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

  private async sendSessionEvent(session: NativeSessionRecord, event: NativeEvent): Promise<void> {
    const scoped: SessionScopedNativeEvent = { ...event, sessionId: session.sessionId };
    await this.deps.sendToFrame(session.tabId, session.frameId,
      nativeSessionEventMessage(scoped)).catch(() => undefined);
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
      nativeSetTitleNonceMessage({ sessionId: session.sessionId, nonce: session.nonce, captureKind: 'direct-fullscreen' })));
    if (!title?.ok) throw new Error('The fullscreen browser window could not be marked for capture.');
    session.originalTitle = title.originalTitle;
    return prepared;
  }

  private async restoreContent(session: NativeSessionRecord): Promise<void> {
    if (session.captureKind === 'direct-fullscreen') {
      const restoreSession = nativeRestoreSessionMessage({
        sessionId: session.sessionId,
        nonce: session.nonce,
        originalTitle: session.originalTitle,
      });
      await this.deps.sendToFrame(session.tabId, session.frameId, restoreSession).catch(() => undefined);
      await this.deps.sendToFrame(session.tabId, 0, nativeRestoreTitleMessage({
        sessionId: session.sessionId,
        nonce: session.nonce,
        originalTitle: session.originalTitle,
      })).catch(() => undefined);
      return;
    }
    const message = nativeRestoreSessionMessage({
      sessionId: session.sessionId,
      nonce: session.nonce,
      originalTitle: session.originalTitle,
    });
    await this.deps.sendToFrame(session.tabId, session.frameId, message).catch(() => undefined);
    if (session.frameId !== 0) {
      await this.deps.sendToFrame(session.tabId, 0, message).catch(() => undefined);
    }
  }

  private async restoreTab(session: NativeSessionRecord): Promise<void> {
    if (session.captureKind !== 'legacy-popup' || session.originalWindowId === undefined
        || session.originalIndex === undefined) return;
    let tab: chrome.tabs.Tab;
    try {
      tab = await chrome.tabs.get(session.tabId);
    } catch {
      return;
    }

    try {
      await chrome.windows.get(session.originalWindowId);
      const destinationTabs = await chrome.tabs.query({ windowId: session.originalWindowId });
      await chrome.tabs.move(session.tabId, {
        windowId: session.originalWindowId,
        index: Math.min(session.originalIndex, destinationTabs.length),
      });
      await chrome.tabs.update(session.tabId, { active: true });
      const state = session.originalWindowState;
      if (!state || state === 'normal') {
        await chrome.windows.update(session.originalWindowId, {
          ...session.originalWindowBounds,
          state: 'normal',
          focused: true,
        });
      } else {
        await chrome.windows.update(session.originalWindowId, { state, focused: state !== 'minimized' });
      }
    } catch {
      if (tab.windowId !== session.originalWindowId) {
        const state = session.originalWindowState;
        const restored = await chrome.windows.create({
          tabId: session.tabId,
          type: 'normal',
          focused: state !== 'minimized',
          ...(!state || state === 'normal' ? session.originalWindowBounds : {}),
        });
        if (restored?.id !== undefined && state && state !== 'normal') {
          await chrome.windows.update(restored.id, { state });
        }
      }
    }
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

  async recoverPersistedSession(): Promise<void> {
    const persisted = await this.store.loadPersistedSession();
    if (!persisted) return;
    await this.store.persistSession(persisted);
    if (!await this.deps.isExtensionEnabled()) {
      await this.stopNativeSession('AniWebScale was disabled.', true);
      return;
    }

    const recoveredTab = await this.findRecoveredSessionTab(persisted);
    if (!recoveredTab || recoveredTab.id === undefined) {
      try {
        await this.transport.connect();
      } catch { void 0; }
      await this.stopNativeSession('Could not recover the saved native capture window.', true, false);
      return;
    }
    if (persisted.captureKind === 'legacy-popup' && recoveredTab.id !== persisted.tabId) {
      persisted.tabId = recoveredTab.id;
      persisted.frameId = 0;
      persisted.popupWindowId = recoveredTab.windowId;
      const windows = await chrome.windows.getAll();
      const normalWindow = windows.find(window => window.type === 'normal' && window.id !== recoveredTab.windowId);
      if (normalWindow?.id !== undefined) persisted.originalWindowId = normalWindow.id;
      await this.store.persistSession(persisted);
    } else if (persisted.captureKind === 'direct-fullscreen') {
      persisted.tabId = recoveredTab.id;
      persisted.sourceWindowId = recoveredTab.windowId;
      await this.store.persistSession(persisted);
    }

    if (persisted.phase !== 'active') {
      try {
        await this.transport.connect();
      } catch { void 0; }
      await this.stopNativeSession('Recovered an interrupted native startup.', true);
      return;
    }

    try {
      const client = await this.transport.connect();
      const status = await client.request<NativeStatusEvent>({
        ...nativeRequestBase(),
        type: 'status',
        sessionId: persisted.sessionId,
      }, 5_000);
      if (status.type === 'status' && (status.state === 'starting' || status.state === 'capturing')) {
        this.latestStatus = {
          active: true,
          sessionId: persisted.sessionId,
          state: status.state,
          message: status.message,
          configuration: persisted.configuration,
        };
        return;
      }
    } catch (error) {
      console.warn('[NativeBridge] Could not reconnect to the saved native session.', error);
    }
    await this.stopNativeSession('The saved native session is no longer running.', true);
  }

  async stopNativeSession(
    reason: string,
    notifyHost: boolean,
    restoreBrowser = true,
    expectedSessionId?: string,
  ): Promise<void> {
    const session = this.store.activeSession ?? await this.store.loadPersistedSession();
    if (!matchesExpectedNativeSession(session, expectedSessionId)) return;
    if (!session) {
      this.latestStatus = { active: false };
      this.transport.disconnect();
      return;
    }
    session.phase = 'stopping';
    await this.store.persistSession(session);
    if (notifyHost && this.transport.currentClient?.connected) {
      try {
        await this.transport.currentClient.request({
          ...nativeRequestBase(),
          type: 'stop',
          sessionId: session.sessionId,
        }, 3_000);
      } catch (error) {
        console.warn('[NativeBridge] Native stop acknowledgement was not received.', error);
      }
    }

    if (restoreBrowser) {
      await this.restoreContent(session);
      if (requiresLegacyPopupRestore(session)) await this.restoreTab(session);
    }
    this.transport.disconnect();
    this.playbackRequestIds.clear();
    await this.store.persistSession(null);
    const currentEnhancement = await this.store.loadActiveEnhancement();
    if (currentEnhancement?.tabId === session.tabId
        && currentEnhancement.frameId === session.frameId
        && currentEnhancement.videoId === session.videoId) {
      await this.store.persistActiveEnhancement(null);
    }
    this.latestStatus = { active: false, state: 'stopped', message: reason };
  }

  async sendPlaybackState(
    sessionId: string,
    playbackActive: boolean,
    mediaTime: number,
  ): Promise<void> {
    const client = await this.transport.connect();
    const base = nativeRequestBase();
    this.playbackRequestIds.add(base.requestId);
    client.post({
      ...base,
      type: 'status',
      sessionId,
      playbackActive,
      mediaTime,
    });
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
      frameGenerationEnabled: settings.frameGenerationEnabled,
    };
    return isNativeConfiguration(configuration) ? configuration : null;
  }

  async disableForSettings(): Promise<void> {
    await this.runSerialized(async () => {
      await this.stopNativeSession('AniWebScale was disabled.', true);
      await this.store.persistActiveEnhancement(null);
    });
  }

  async handleTabNavigated(tabId: number): Promise<void> {
    await this.runSerialized(async () => {
      const current = await this.store.loadActiveEnhancement();
      if (current?.tabId === tabId) await this.store.persistActiveEnhancement(null);
      const session = this.store.activeSession;
      if (session?.tabId === tabId) {
        await this.stopNativeSession('The source tab navigated.', true, true, session.sessionId);
      }
    });
  }

  async handleTabRemoved(tabId: number): Promise<void> {
    await this.runSerialized(async () => {
      const current = await this.store.loadActiveEnhancement();
      if (current?.tabId === tabId) await this.store.persistActiveEnhancement(null);
      const session = this.store.activeSession;
      if (session?.tabId === tabId) {
        await this.stopNativeSession('The source tab was closed.', true, false, session.sessionId);
      }
    });
  }

  async handleWindowRemoved(windowId: number): Promise<void> {
    await this.runSerialized(async () => {
      const session = this.store.activeSession;
      const captureWindowId = session?.captureKind === 'direct-fullscreen'
        ? session.sourceWindowId
        : session?.popupWindowId;
      if (session && captureWindowId === windowId && session.phase !== 'stopping') {
        await this.stopNativeSession('The capture browser window was closed.', true, true, session.sessionId);
      }
    });
  }
}
