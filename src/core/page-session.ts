import { errorMessage } from '../shared/error-message';
import { initializeOnPage, reapplySettings, getManagedEnhancers, getEnhancer } from './video-manager';
import { NativeIsolationSession, NativeInputBridge, showNotice } from './native-isolation';
import { installIframeSiteAccessProbe } from './iframe-site-access';
import { isVideoInFullscreenContext } from '../shared/fullscreen-video';
import { calculateRenderedVideoRect } from '../shared/video-content-rect';
import { hostnameForOrigin, parseFrameMessage } from '../shared/runtime-messages';
import { nativeStopMessage } from '../shared/runtime-messages';
import { nativeConsentPrompt } from '../shared/native-consent';
import { shouldApplySettingsChange } from '../utils/settings-change';
import { getSettings } from '../utils/settings';
import { installLogForwarder, installLocalE2ETestBridge } from './e2e-adapter';
import { fireAndForget } from '../shared/async-serializer';
import { initDebugLogging, log, setVerboseLogging } from '../utils/logger';

const isolation = new NativeIsolationSession();
const inputBridge = new NativeInputBridge(isolation);

function selectNativeVideo(videoId?: string): HTMLVideoElement | null {
  if (videoId) {
    const active = isolation.activeVideo;
    if (active?.dataset.anime4kVideoId === videoId) return active;
    const managed = getManagedEnhancers().find(enhancer => enhancer.getVideoId() === videoId);
    if (managed) return managed.getVideoElement();
  }
  return isolation.selectVideo(videoId);
}

async function handleRuntimeMessage(request: unknown): Promise<unknown> {
  const parsed = parseFrameMessage(request);
  if (parsed.kind === 'unknown') return undefined;
  if (parsed.kind === 'invalid') return { ok: false, message: parsed.message };
  const message = parsed.message;

  switch (message.type) {
    case 'SETTINGS_APPLY': {
      const result = await reapplySettings();
      return { ok: true, applied: result.status === 'SUCCESS' };
    }
    case 'ANIME4K_DIAGNOSTICS':
      return { videos: getManagedEnhancers().map(enhancer => enhancer.getDiagnostics()) };
    case 'ANIME4K_FORCE_STOP': {
      const active = isolation.activeVideo;
      const video = active?.dataset.anime4kVideoId === message.videoId
        ? active
        : isolation.findVideosDeep().find(candidate => candidate.dataset.anime4kVideoId === message.videoId);
      const enhancer = video ? getEnhancer(video) : undefined;
      if (!enhancer) return { ok: true, alreadyStopped: true };
      fireAndForget(enhancer.stopEnhancement({ releaseClaim: false }), 'PageSession', 'Force stop');
      return { ok: true };
    }

    case 'NATIVE_CONSENT_REQUEST': {
      const allowed = window.confirm(nativeConsentPrompt(message.origin ?? 'this website'));
      return { allowed };
    }

    case 'NATIVE_PREPARE_FULLSCREEN': {
      const video = selectNativeVideo(message.videoId);
      if (!video || !isVideoInFullscreenContext(video)) {
        return { ok: false, message: 'The selected video is not in player fullscreen.' };
      }
      const stage = isolation.intrinsicCaptureStage(video);
      const state = isolation.activate(
        message.sessionId,
        message.nonce,
        isolation.chooseCaptureRoot(video),
        video,
        stage,
      );
      return {
        ok: true,
        originalTitle: state.originalTitle,
        intrinsicWidth: video.videoWidth || stage.sourceWidth,
        intrinsicHeight: video.videoHeight || stage.sourceHeight,
        targetWidth: stage.targetWidth,
        targetHeight: stage.targetHeight,
      };
    }

    case 'NATIVE_MEASURE_FULLSCREEN': {
      const video = selectNativeVideo(message.videoId);
      const stagedSession = message.sessionId !== undefined
        && isolation.active?.sessionId === message.sessionId
        && isolation.activeVideo === video;
      if (!video || (!stagedSession && !isVideoInFullscreenContext(video))) {
        return { ok: false, message: 'Player fullscreen ended before capture started.' };
      }
      const rect = video.getBoundingClientRect();
      const style = getComputedStyle(video);
      const rendered = calculateRenderedVideoRect({
        left: rect.left,
        top: rect.top,
        width: rect.width,
        height: rect.height,
        videoWidth: video.videoWidth,
        videoHeight: video.videoHeight,
        objectFit: style.objectFit,
        objectPosition: style.objectPosition,
      });
      return {
        ok: true,
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
        devicePixelRatio,
        videoRect: rendered,
      };
    }

    case 'NATIVE_SET_TITLE_NONCE': {
      const { originalTitle } = isolation.applyNonceTitle(
        message.sessionId,
        message.nonce,
      );
      return { ok: true, originalTitle };
    }

    case 'NATIVE_RESTORE_SESSION':
      isolation.restore(message.sessionId, message.originalTitle);
      return { ok: true };

    case 'NATIVE_RESTORE_TITLE':
      isolation.restoreDirectTitle(message.sessionId, message.originalTitle);
      return { ok: true };

    case 'NATIVE_POINTER_EVENT':
      inputBridge.dispatchPointer(message);
      return { ok: true };

    case 'NATIVE_MEDIA_COMMAND_EVENT':
      return {
        ok: true,
        ...await inputBridge.runMediaCommand(message.command, message.value),
      };

    case 'NATIVE_SESSION_EVENT': {
      const event = message.event;
      if (event.type === 'error') showNotice(event.message || 'Native renderer error.', true);
      else if (event.type === 'status' && event.state === 'capturing') showNotice('AniWebScale native rendering is active.');
      window.dispatchEvent(new CustomEvent('anime4k-native-session', { detail: event }));
      return { ok: true };
    }

    case 'SITE_ACCESS_RESULT': {
      const host = hostnameForOrigin(message.origin);
      if (message.outcome === 'denied') {
        showNotice(`Access to ${host} was denied. You can allow it later from the AniWebScale popup.`, true);
      } else if (message.outcome === 'granted') {
        if (message.applied === false) {
          showNotice(`AniWebScale has access to ${host}, but the player could not be reached. Reload the page to apply it.`, true);
        } else {
          showNotice(`AniWebScale can now enhance this player (${host}).`);
        }
      }
      return { ok: true };
    }
  }
}

export function initializePageSession(): void {
  let settingsApplyTimer: ReturnType<typeof setTimeout> | null = null;
  function scheduleSettingsApply(): void {
    if (settingsApplyTimer !== null) return;
    settingsApplyTimer = setTimeout(() => {
      settingsApplyTimer = null;
      void reapplySettings().catch(error => {
        log.info('[AniWebScale] Could not apply changed fullscreen settings:', errorMessage(error));
      });
    }, 0);
  }

  chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (typeof sender.id === 'string' && sender.id.length > 0 && sender.id !== chrome.runtime.id) {
      sendResponse({ ok: false, message: 'Unknown sender.' });
      return;
    }
    const parsed = parseFrameMessage(request);
    if (parsed.kind === 'message' && parsed.message.type === 'NATIVE_POINTER_EVENT') {
      inputBridge.dispatchPointer(parsed.message);
      return false;
    }
    void handleRuntimeMessage(request).then(sendResponse, error => {
      log.error('[AniWebScale] Content message handler failed.', error);
      sendResponse({ ok: false, message: errorMessage(error) });
    });
    return true;
  });

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === 'local' && changes.verboseLogging) {
      setVerboseLogging(changes.verboseLogging.newValue === true);
    }
    if (changes.extensionEnabled?.newValue === true) installIframeSiteAccessProbe();
    if (!shouldApplySettingsChange(changes, areaName)) return;
    scheduleSettingsApply();
  });

  void initDebugLogging();
  if (__ANIME4K_E2E__) installLogForwarder();
  if (__ANIME4K_E2E__) installLocalE2ETestBridge();
  log.info('[AniWebScale] content build 1.0.15 (realesrgan freeDimensionOverrides, shader-f16 conv accumulation when available)');
  void initializeOnPage();
  void getSettings().then(settings => {
    if (settings.extensionEnabled !== false) installIframeSiteAccessProbe();
  }).catch(() => undefined);
  window.addEventListener('anime4k-video-reattached', event => {
    const detail = (event as CustomEvent<{ videoId?: string; video?: HTMLVideoElement }>).detail;
    if (detail?.video instanceof HTMLVideoElement && typeof detail.videoId === 'string') {
      isolation.reattachVideo(detail.videoId, detail.video);
    }
  });

  window.addEventListener('pagehide', () => {
    const isolationSessionId = isolation.isolationSessionId;
    if (isolationSessionId) {
      void chrome.runtime.sendMessage(nativeStopMessage({ sessionId: isolationSessionId })).catch(error => { log.debug('[AniWebScale] Native stop on pagehide failed', error); });
    }
    const directSessionId = isolation.directTitleSessionId;
    if (directSessionId) {
      void chrome.runtime.sendMessage(nativeStopMessage({ sessionId: directSessionId })).catch(error => { log.debug('[AniWebScale] Native stop on pagehide failed', error); });
    }
  });

  window.addEventListener('pageshow', event => {
    if (!(event).persisted) return;
    const isolationSessionId = isolation.isolationSessionId;
    if (isolationSessionId) isolation.restore(isolationSessionId);
    const directSessionId = isolation.directTitleSessionId;
    if (directSessionId) isolation.restoreDirectTitle(directSessionId);
    void initializeOnPage();
  });
}
