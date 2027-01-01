import { injectSiteScripts } from '../site-access';
import { errorMessage } from '../shared/error-message';
import { log } from '../utils/logger';

const RELOAD_BADGE_TEXT = '!';
const RELOAD_BADGE_COLOR = '#f4dda0';

async function requestTabReload(tabId: number): Promise<void> {
  await Promise.all([
    chrome.action.setBadgeText({ tabId, text: RELOAD_BADGE_TEXT }),
    chrome.action.setBadgeBackgroundColor({ tabId, color: RELOAD_BADGE_COLOR }),
    chrome.action.setTitle({ tabId, title: `AniWebScale: ${chrome.i18n.getMessage('popupReloadDetail')}` }),
  ]);
}

async function activateTab(tabId: number): Promise<void> {
  const injected = await injectSiteScripts(tabId);
  if (injected) await chrome.action.setBadgeText({ tabId, text: '' });
  else await requestTabReload(tabId);
}

export async function activateGrantedTabs(patterns: string[]): Promise<void> {
  if (patterns.length === 0) return;
  const tabs = await chrome.tabs.query({ url: patterns, discarded: false });
  await Promise.all(tabs.map(async tab => {
    if (tab.id === undefined) return;
    await activateTab(tab.id).catch(error => {
      log.warn('[Site access] Could not activate an open tab.', errorMessage(error));
    });
  }));
}
