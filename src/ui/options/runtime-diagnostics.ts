import { parseVideoDiagnosticsReply, type VideoDiagnostics } from '../../shared/video-diagnostics';

export async function collectVideoDiagnostics(tabId: number): Promise<VideoDiagnostics[]> {
  const frames = await chrome.webNavigation.getAllFrames({ tabId }).catch(() => null);
  const frameIds = frames?.map(frame => frame.frameId) ?? [0];
  const replies = await Promise.all(frameIds.map(async frameId => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const reply: unknown = await Promise.race([
        chrome.tabs.sendMessage(tabId, { type: 'ANIME4K_DIAGNOSTICS' }, { frameId }),
        new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 1500); }),
      ]);
      return parseVideoDiagnosticsReply(reply);
    } catch {
      return [];
    } finally {
      clearTimeout(timer);
    }
  }));
  return replies.flat();
}
