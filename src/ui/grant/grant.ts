import './grant.css';
import '../common-vars.css';
import '../theme-manager';
import { sitePatternForUrl, injectSiteScripts } from '../../site-access';
import { hostnameForOrigin, parseStatusResponse, siteAccessSyncMessage } from '../../shared/runtime-messages';
import { initI18n, localizeDocument, message } from '../i18n';
import { log } from '../../utils/logger';


const params = new URLSearchParams(location.search);
const origin = params.get('origin');
const tabIdRaw = params.get('tabId');
const tabId = tabIdRaw !== null && /^\d+$/.test(tabIdRaw) ? Number(tabIdRaw) : undefined;

document.addEventListener('DOMContentLoaded', async () => {
  await initI18n();
  localizeDocument();

  const grant = document.getElementById('grant') as HTMLButtonElement;
  const closeGrant = document.getElementById('close-grant') as HTMLButtonElement | null;
  const host = document.getElementById('host') as HTMLElement;
  const status = document.getElementById('status') as HTMLDivElement;
  closeGrant?.addEventListener('click', () => window.close());

  const pattern = origin ? sitePatternForUrl(origin) : null;
  if (!origin || !pattern) {
    status.textContent = message('grantInvalid', 'This request is invalid. Close this tab and try again.');
    status.dataset.tone = 'error';
    return;
  }
  host.textContent = origin ? hostnameForOrigin(origin) : origin;
  const favicon = document.getElementById('host-favicon') as HTMLImageElement | null;
  if (favicon) {
    favicon.addEventListener('error', () => favicon.remove(), { once: true });
    favicon.hidden = false;
    favicon.src = `${origin}/favicon.ico`;
  }

  async function syncAndInject(): Promise<void> {
    try {
      const response: unknown = await chrome.runtime.sendMessage(siteAccessSyncMessage());
      const parsed = parseStatusResponse(response);
      if (!parsed.ok) throw new Error(parsed.message ?? 'Site access could not be applied.');
    } catch { void 0; }
    if (tabId !== undefined) {
      try {
        await injectSiteScripts(tabId);
      } catch { void 0; }
    }
  }

  function finish(success: boolean, text: string): void {
    status.textContent = text;
    status.dataset.tone = success ? 'success' : 'error';
    if (success) {
      setTimeout(() => window.close(), 1500);
    } else {
      grant.disabled = false;
    }
  }

  void chrome.permissions.contains({ origins: [pattern] }).then(async alreadyGranted => {
    if (alreadyGranted) {
      grant.disabled = true;
      status.textContent = message('grantAlreadyGranted', 'Access already granted. Applying it to the open tab...');
      await syncAndInject();
      finish(true, message('grantDonePlay', 'Done. Switch back to your video and play it.'));
      return;
    }
    grant.disabled = false;
  }).catch(() => {
    grant.disabled = false;
  });

  grant.addEventListener('click', async () => {
    grant.disabled = true;
    status.textContent = '';
    let granted: boolean;
    try {
      granted = await chrome.permissions.request({ origins: [pattern] });
    } catch (error) {
      log.error('[AniWebScale] Grant page permission request failed.', error);
      finish(false, message('grantRefused', 'The browser refused the request. Grant access from the extension popup instead.'));
      return;
    }
    if (!granted) {
      finish(false, message('grantDenied', 'Access was denied. You can grant it later from the extension popup.'));
      return;
    }
    status.textContent = message('grantApplying', 'Access granted. Applying it to the open tab...');
    await syncAndInject();
    finish(true, message('grantDoneFullscreen', 'Done. Switch back to your video and enter fullscreen.'));
  });
});


