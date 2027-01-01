import { errorMessage } from '../../shared/error-message';
import '../common-vars.css';
import '../form-controls.css';
import './popup.css';
import { getSettings } from '../../utils/settings';
import type { Anime4KWebExtSettings } from '../../types';
import { subscribeRenderSettings } from '../../utils/settings-change';
import {
  describeSiteAccess,
  getPlayerFrameOrigins,
  grantSiteAccess,
  revokeSiteAccess,
} from '../../site-access';
import { renderEnhancementSelects, renderToggle } from '../enhancement-controls';
import { createModeUiUpdater } from '../mode-ui';
import '../theme-manager';
import { localizeDocument, message, initI18n } from '../i18n';
import { collectRenderSettings, createSettingsController, syncRenderSettings } from '../settings-controller';
import { log } from '../../utils/logger';
import { requestNativeMessagingPermission } from '../../native/client';

interface SiteAccessSnapshot {
  tabId: number;
  url: string;
  access: 'own' | 'broad' | 'none';
  playerPatterns: string[];
}

async function inspectSiteAccess(): Promise<SiteAccessSnapshot | null> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const status = await describeSiteAccess(tab?.url);
  if (tab?.id === undefined || !tab.url || !status) return null;
  const playerPatterns = status.access === 'none' ? await getPlayerFrameOrigins(tab.id) : [];
  return { tabId: tab.id, url: tab.url, access: status.access, playerPatterns };
}

async function initPopup(): Promise<void> {
  const settingsPromise = getSettings();
  const siteAccessPromise = inspectSiteAccess();
  await initI18n();
  localizeDocument();

  const enhancementRoot = document.getElementById('enhancement-controls') as HTMLDivElement;
  const controls = renderEnhancementSelects(enhancementRoot, 'A', { mixedView: true, includeStatistics: true });
  const { mode, quality, backend, realesrganCap, description: modeDescription, mixedView, statistics: statisticsToggle } = controls;
  const statistics = statisticsToggle as HTMLInputElement;
  const extensionEnabled = renderToggle(
    document.getElementById('extension-toggle') as HTMLDivElement,
    {
      id: 'extension-enabled',
      titleKey: 'extensionEnabled',
      titleFallback: 'Extension enabled',
      compact: true,
    },
  );
  const openOptions = document.getElementById('open-options') as HTMLButtonElement;
  const status = document.getElementById('status') as HTMLDivElement;
  const version = document.getElementById('version') as HTMLSpanElement;
  const siteAccessCard = document.getElementById('site-access-card') as HTMLElement;
  const siteAccessSummary = document.getElementById('site-access-summary') as HTMLElement;
  const siteAccessButton = document.getElementById('site-access') as HTMLButtonElement;
  const nativeWarning = document.getElementById('native-warning') as HTMLElement;


  let activeSite: SiteAccessSnapshot | null = null;

  const renderSiteAccess = (snapshot: SiteAccessSnapshot | null): void => {
    if (!snapshot) {
      activeSite = null;
      siteAccessCard.dataset.state = 'unavailable';
      siteAccessSummary.textContent = message('siteAccessUnavailable', 'Site access is unavailable on this page.');
      siteAccessButton.style.display = '';
      siteAccessButton.disabled = true;
      siteAccessButton.textContent = message('siteAccessUnavailableAction', 'Unavailable');
      return;
    }
    activeSite = snapshot;
    siteAccessCard.dataset.state = snapshot.access === 'none' ? 'missing' : 'granted';
    siteAccessSummary.textContent = snapshot.access === 'own'
      ? message('siteAccessGranted', 'Allowed on {site}.', { site: new URL(snapshot.url).host })
      : snapshot.access === 'broad'
        ? message('siteAccessViaAllowAll', 'Allowed on every site.')
        : message('siteAccessMissing', 'Not allowed on {site} yet.', { site: new URL(snapshot.url).host });
    siteAccessButton.style.display = '';
    siteAccessButton.textContent = snapshot.access === 'own'
      ? message('removeSiteAccess', 'Remove access')
      : snapshot.access === 'broad'
        ? message('removeAllowAllSiteAccess', 'Remove allow-all access')
        : message('allowSiteAccess', 'Allow this site');
    siteAccessButton.disabled = false;
  };

  const refreshSiteAccess = async (): Promise<void> => {
    renderSiteAccess(await inspectSiteAccess());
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

  version.textContent = chrome.runtime.getManifest().version;
  const updateModeUi = createModeUiUpdater({
    mode,
    quality,
    backend,
    realesrganCap,
    description: modeDescription,
    nativeWarning,
    mixedView,
  });
  enhancementRoot.addEventListener('mixedviewchange', updateModeUi);

  function applyPopupSettings(settings: Partial<Anime4KWebExtSettings>): void {
    const changes: Record<string, chrome.storage.StorageChange> = {};
    for (const [key, value] of Object.entries<unknown>(settings)) changes[key] = { newValue: value };
    syncRenderSettings(changes, { mode, quality, backend, realesrganCap, statistics }, { extensionEnabled });
    updateModeUi();
  }

  const initialSettings = await settingsPromise;
  applyPopupSettings(initialSettings);
  subscribeRenderSettings(settings => {
    applyPopupSettings(settings);
  });
  void siteAccessPromise.then(renderSiteAccess, error => {
    log.warn('[AniWebScale] Could not inspect site access:', error);
    siteAccessCard.dataset.state = 'unavailable';
    siteAccessSummary.textContent = message('siteAccessCheckFailed', 'Site access could not be checked.');
    siteAccessButton.textContent = message('siteAccessUnavailableAction', 'Unavailable');
    siteAccessButton.disabled = true;
  });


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
    controls: { mode, quality, backend, realesrganCap, statistics },
    additionalControls: [extensionEnabled],
    collectSettings: () => ({
      ...collectRenderSettings({ mode, quality, backend, realesrganCap, statistics }),
      extensionEnabled: extensionEnabled.checked,
    }),
    showStatus,
    onChange: updateModeUi,
    appliedFor: () => {
      const text = pendingToggleStatus;
      pendingToggleStatus = undefined;
      return text;
    },
    messages: () => ({
      saving: message('saving', 'Saving...'),
      applied: message('settingsSavedApplied', 'Settings saved and applied.'),
      savedNotApplied: message('settingsSavedNotApplied', 'Settings saved, but could not be applied.'),
      failed: message('settingsSaveFailed', 'Could not save settings.'),
    }),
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
