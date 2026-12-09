import { errorMessage } from '../../shared/error-message';
import '../common-vars.css';
import '../form-controls.css';
import './popup.css';
import { getSettings } from '../../utils/settings';
import { subscribeRenderSettings } from '../../utils/settings-change';
import {
  describeSiteAccess,
  getPlayerFrameOrigins,
  grantSiteAccess,
  revokeSiteAccess,
} from '../../site-access';
import { renderEnhancementSelects, renderToggle, renderEnhancementToggles } from '../enhancement-controls';
import { refreshModeUi } from '../mode-ui';
import '../theme-manager';
import { localizeDocument, message, initI18n } from '../i18n';
import { collectRenderSettings, createSettingsController, syncRenderSettings } from '../settings-controller';
import { log } from '../../utils/logger';
import { requestNativeMessagingPermission } from '../../native/client';

async function initPopup(): Promise<void> {
  await initI18n();
  localizeDocument();

  const controls = renderEnhancementSelects(
    document.getElementById('enhancement-controls') as HTMLDivElement,
  );
  const { mode, quality, backend, realesrganCap } = controls;
  const extensionEnabled = renderToggle(
    document.getElementById('extension-toggle') as HTMLDivElement,
    {
      id: 'extension-enabled',
      titleKey: 'extensionEnabled',
      titleFallback: 'Extension enabled',
      compact: true,
    },
  );
  const toggles = renderEnhancementToggles(
    document.getElementById('enhancement-toggles') as HTMLDivElement,
    { includeStatistics: true, compact: true },
  );
  const statistics = toggles.statistics as HTMLInputElement;
  const frameGeneration = toggles.frameGeneration;
  const modeDescription = document.getElementById('mode-description') as HTMLParagraphElement;
  const openOptions = document.getElementById('open-options') as HTMLButtonElement;
  const status = document.getElementById('status') as HTMLDivElement;
  const version = document.getElementById('version') as HTMLSpanElement;
  const siteAccessCard = document.getElementById('site-access-card') as HTMLElement;
  const siteAccessSummary = document.getElementById('site-access-summary') as HTMLElement;
  const siteAccessButton = document.getElementById('site-access') as HTMLButtonElement;
  const nativeWarning = document.getElementById('native-warning') as HTMLElement;


  let activeSite: { tabId: number; url: string; access: 'own' | 'broad' | 'none'; playerPatterns: string[] } | null = null;

  const refreshSiteAccess = async (): Promise<void> => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const status = await describeSiteAccess(tab?.url);
    if (tab?.id === undefined || !tab.url || !status) {
      activeSite = null;
      siteAccessCard.dataset.state = 'unavailable';
      siteAccessSummary.textContent = message('siteAccessUnavailable', 'Site access is unavailable on this page.');
      siteAccessButton.style.display = '';
      siteAccessButton.disabled = true;
      siteAccessButton.textContent = message('siteAccessUnavailableAction', 'Unavailable');
      return;
    }

    const playerPatterns = status.access === 'none'
      ? await getPlayerFrameOrigins(tab.id)
      : [];

    activeSite = { tabId: tab.id, url: tab.url, access: status.access, playerPatterns };
    siteAccessCard.dataset.state = status.access === 'none' ? 'missing' : 'granted';
    siteAccessSummary.textContent = status.access === 'own'
      ? message('siteAccessGranted', 'AniWebScale can enhance videos on {site}.', { site: new URL(tab.url).host })
      : status.access === 'broad'
        ? message('siteAccessViaAllowAll', 'AniWebScale is allowed on every site through an allow-all grant.')
        : message('siteAccessMissing', 'Allow access only for {site} to enhance its videos.', { site: new URL(tab.url).host });
    siteAccessButton.style.display = '';
    siteAccessButton.textContent = status.access === 'own'
      ? message('removeSiteAccess', 'Remove access')
      : status.access === 'broad'
        ? message('removeAllowAllSiteAccess', 'Remove allow-all access')
        : message('allowSiteAccess', 'Allow this site');
    siteAccessButton.disabled = false;
  };

  siteAccessButton.addEventListener('click', async () => {
    if (!activeSite) return;
    const selected = activeSite;
    siteAccessButton.disabled = true;
    status.textContent = selected.access === 'none'
      ? message('requestingSiteAccess', 'Requesting site access...')
      : message('removingSiteAccess', 'Removing site access...');
    try {
      if (selected.access === 'none') {
        const outcome = await grantSiteAccess(
          { id: selected.tabId, url: selected.url },
          selected.playerPatterns,
        );
        status.textContent = outcome === 'injected'
          ? message('siteAccessReady', 'Site access granted. AniWebScale is ready here.')
          : outcome === 'reload-required'
            ? message('siteAccessGrantedReload', 'Site access granted. Reload the page to activate AniWebScale.')
            : message('siteAccessNotGranted', 'Site access was not granted.');
      } else {
        const changed = await revokeSiteAccess(selected.url);
        status.textContent = changed
          ? message('siteAccessRemoved', 'Site access removed. Reload the page to finish cleanup.')
          : message('siteAccessRemoveFailed', 'Site access was not removed.');
      }
    } catch (error) {
      log.error('[AniWebScale] Could not change site access:', error);
      status.textContent = error instanceof Error
        ? error.message
        : message('siteAccessChangeFailed', 'Could not change site access.');
    } finally {
      await refreshSiteAccess().catch(error => {
        log.warn('[AniWebScale] Could not refresh site access state:', error);
        siteAccessButton.disabled = false;
      });
    }
  });

  await refreshSiteAccess().catch(error => {
    log.warn('[AniWebScale] Could not inspect site access:', error);
    siteAccessCard.dataset.state = 'unavailable';
    siteAccessSummary.textContent = message('siteAccessCheckFailed', 'Site access could not be checked.');
    siteAccessButton.textContent = message('siteAccessUnavailableAction', 'Unavailable');
    siteAccessButton.disabled = true;
  });

  version.textContent = chrome.runtime.getManifest().version;
  const updateModeUi = () => {
    refreshModeUi({
    mode,
    quality,
    backend,
    realesrganCap,
    frameGeneration,
    description: modeDescription,
    nativeWarning,
    });
  };

  let refreshRevision = 0;
  async function refreshPopupSettings(): Promise<void> {
    const revision = ++refreshRevision;
    const settings = await getSettings();
    if (revision !== refreshRevision) return;
    const changes: Record<string, chrome.storage.StorageChange> = {};
    for (const [key, value] of Object.entries<unknown>(settings as unknown as Record<string, unknown>)) changes[key] = { newValue: value };
    syncRenderSettings(changes, { mode, quality, backend, realesrganCap, statistics, frameGeneration }, { extensionEnabled });
    updateModeUi();
  }

  subscribeRenderSettings(() => {
    void refreshPopupSettings().catch(error => log.warn('[AniWebScale] Could not refresh settings.', error));
  });

  await refreshPopupSettings();


  let statusTimer: ReturnType<typeof setTimeout> | undefined;
  const showStatus = (text: string): void => {
    status.textContent = text;
    clearTimeout(statusTimer);
    statusTimer = setTimeout(() => { status.textContent = ''; }, 3000);
  };
  let pendingToggleStatus: string | undefined;
  extensionEnabled.addEventListener('change', () => {
    pendingToggleStatus = extensionEnabled.checked
      ? message('extensionEnabledStatus', 'Extension enabled.')
      : message('extensionDisabledStatus', 'Extension disabled.');
  });
  createSettingsController({
    controls: { mode, quality, backend, realesrganCap, statistics, frameGeneration },
    additionalControls: [extensionEnabled],
    collectSettings: () => ({
      ...collectRenderSettings({ mode, quality, backend, realesrganCap, statistics, frameGeneration }),
      extensionEnabled: extensionEnabled.checked,
    }),
    showStatus,
    onChange: updateModeUi,
    appliedFor: () => {
      const text = pendingToggleStatus;
      pendingToggleStatus = undefined;
      return text;
    },
    messages: {
      saving: message('saving', 'Saving...'),
      applied: message('settingsSavedApplied', 'Settings saved and applied.'),
      savedNotApplied: message('settingsSavedNotApplied', 'Settings saved, but could not be applied.'),
      failed: message('settingsSaveFailed', 'Could not save settings.'),
    },
  });

  backend.addEventListener('change', () => {
    if (backend.value === 'native') void requestNativeMessagingPermission();
  });

  openOptions.addEventListener('click', () => chrome.runtime.openOptionsPage());
}

document.addEventListener('DOMContentLoaded', () => {
  initPopup().catch(error => {
    log.error('[Anime4K] popup init failed:', error);
    const status = document.getElementById('status');
    if (status) status.textContent = `Anime4K: ${errorMessage(error)}`;
  });
});
