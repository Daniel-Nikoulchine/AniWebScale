import type { VideoDiagnostics } from '../../shared/video-diagnostics';
import type { TabVideos } from '../tab-videos';
import { profileForSettings } from '../enhancement-controls';
import { MODE_PRESENTATIONS } from '../mode-select';
import { message, shortLabel } from '../i18n';

export interface PopupSite {
  host: string;
  access: 'own' | 'broad' | 'none';
}

interface PopupStatusInput {
  enabled: boolean;
  processing: boolean;
  site: PopupSite | null;
  tab: TabVideos | null;
}

export interface PopupStatus {
  tone: 'off' | 'neutral' | 'warning' | 'ready' | 'active' | 'error';
  title: string;
  detail: string;
  action: 'allow' | 'reload' | null;
}

function enhancementName(video: VideoDiagnostics): string {
  if (!video.mode) return 'AniWebScale';
  switch (video.quality ? profileForSettings(video.mode, video.quality) : null) {
    case 'balanced': return message('profileBalanced', 'Balanced');
    case 'strong': return message('profileStrong', 'Strong');
    case 'ai': return message('profileAiMax', 'AI Max');
    case null: {
      const presentation = MODE_PRESENTATIONS[video.mode];
      return shortLabel(message(presentation.optionKey, presentation.optionLabel));
    }
  }
}

function runningDetail(video: VideoDiagnostics): string {
  const source = `${video.source.height}p`;
  const resolution = video.output ? `${source} → ${video.output.height}p` : source;
  return video.fps === null ? resolution : `${resolution} · ${Math.round(video.fps)} FPS`;
}

export function derivePopupStatus({ enabled, processing, site, tab }: PopupStatusInput): PopupStatus {
  if (!enabled) {
    return {
      tone: 'off',
      title: message('popupOffTitle', 'Turned off'),
      detail: message('popupOffDetail', 'Turn AniWebScale on with the switch above.'),
      action: null,
    };
  }
  if (!site) {
    return {
      tone: 'neutral',
      title: message('popupUnavailableTitle', 'Not available on this page'),
      detail: message('popupUnavailableDetail', 'Open a website with a video.'),
      action: null,
    };
  }
  const { host } = site;
  if (site.access === 'none' && tab?.mainFrameReachable) {
    return {
      tone: 'warning',
      title: message('popupRemovedTitle', 'Access removed'),
      detail: message('popupRemovedDetail', 'AniWebScale stays active on this page until you reload it.'),
      action: 'reload',
    };
  }
  if (site.access === 'none') {
    return {
      tone: 'warning',
      title: message('siteAccessMissing', 'Not allowed on {site} yet', { site: host }),
      detail: message('popupAllowDetail', 'AniWebScale needs your permission to enhance videos here.'),
      action: 'allow',
    };
  }
  if (!processing) {
    return {
      tone: 'off',
      title: message('popupModeOffTitle', 'Enhancement is off'),
      detail: message('popupModeOffDetail', 'Pick a profile below to turn it on.'),
      action: null,
    };
  }
  if (!tab) {
    return {
      tone: 'neutral',
      title: message('popupCheckingTitle', 'Checking {site}...', { site: host }),
      detail: message('popupCheckingDetail', 'Looking for videos on this page.'),
      action: null,
    };
  }
  if (!tab.reachable) {
    return {
      tone: 'warning',
      title: message('popupReloadTitle', 'Reload the page'),
      detail: message('popupReloadDetail', 'AniWebScale is allowed here and starts after a reload.'),
      action: 'reload',
    };
  }
  const running = tab.videos.find(video => video.presentation === 'webgpu' || video.presentation === 'native-windows');
  if (running) {
    return {
      tone: 'active',
      title: message('popupRunningTitle', 'Running now: {name}', { name: enhancementName(running) }),
      detail: runningDetail(running),
      action: null,
    };
  }
  if (tab.videos.some(video => video.presentation === 'starting')) {
    return {
      tone: 'active',
      title: message('popupStartingTitle', 'Starting...'),
      detail: message('popupStartingDetail', 'The enhanced picture appears in a moment.'),
      action: null,
    };
  }
  const failed = tab.videos.find(video => video.lastError !== null);
  if (failed?.lastError) {
    return {
      tone: 'error',
      title: message('popupFailedTitle', 'The last start failed'),
      detail: failed.lastError,
      action: null,
    };
  }
  if (tab.videos.length === 0) {
    return {
      tone: 'ready',
      title: message('popupReadyTitle', 'Ready on {site}', { site: host }),
      detail: message('popupNoVideoDetail', 'No video found yet. Start one and switch to fullscreen.'),
      action: null,
    };
  }
  return {
    tone: 'ready',
    title: message('popupReadyTitle', 'Ready on {site}', { site: host }),
    detail: message('popupReadyDetail', 'Switch the video to fullscreen and the enhancement starts.'),
    action: null,
  };
}
