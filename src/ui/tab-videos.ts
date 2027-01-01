import { parseVideoDiagnosticsReply, type VideoDiagnostics } from '../shared/video-diagnostics';
import { log } from '../utils/logger';

export interface TabVideos {
  reachable: boolean;
  mainFrameReachable: boolean;
  videos: VideoDiagnostics[];
}

const FRAME_REPLY_TIMEOUT_MS = 1500;

export async function queryTabVideos(tabId: number): Promise<TabVideos> {
  const frames = await chrome.webNavigation.getAllFrames({ tabId }).catch(error => {
    log.debug('[Diagnostics] Frame enumeration failed', error);
    return null;
  });
  const frameIds = frames?.map(frame => frame.frameId) ?? [0];
  const replies = await Promise.all(frameIds.map(async (frameId): Promise<VideoDiagnostics[] | null> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const reply: unknown = await Promise.race([
        chrome.tabs.sendMessage(tabId, { type: 'ANIME4K_DIAGNOSTICS' }, { frameId }),
        new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), FRAME_REPLY_TIMEOUT_MS); }),
      ]);
      return reply ? parseVideoDiagnosticsReply(reply) : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }));
  return {
    reachable: replies.some(videos => videos !== null),
    mainFrameReachable: (replies[frameIds.indexOf(0)] ?? null) !== null,
    videos: replies.flatMap(videos => videos ?? []),
  };
}
