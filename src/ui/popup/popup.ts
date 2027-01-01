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
import { isProcessingEnabled } from '../../shared/presets';
import type { Anime4KWebExtSettings, EnhancementMode } from '../../types';
import { renderEnhancementSelects, renderToggle } from '../enhancement-controls';
import { createModeUiUpdater } from '../mode-ui';
import '../theme-manager';
import { localizeDocument, message, initI18n } from '../i18n';
import { queryTabVideos, type TabVideos } from '../tab-videos';
import { derivePopupStatus, type PopupSite, type PopupStatus } from './popup-status';
import { collectRenderSettings, createSettingsController, syncRenderSettings, type StatusTone } from '../settings-controller';
import { log } from '../../utils/logger';
import { requestNativeMessagingPermission } from '../../native/client';

const TAB_REFRESH_INTERVAL_MS = 1000;

interface ActiveSite extends PopupSite {
  tabId: number;
  url: string;
  playerPatterns: string[];
}

async function inspectActiveTab(known: ActiveSite | null): Promise<{ site: ActiveSite | null; videos: TabVideos | null }> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const url = tab?.url ?? (known && known.tabId === tab?.id ? known.url : undefined);
  const siteAccess = await describeSiteAccess(url);
  if (tab?.id === undefined || !url || !siteAccess) return { site: null, videos: null };
  const { access } = siteAccess;
  const site: ActiveSite = {
    tabId: tab.id,
    url,
    host: new URL(url).host,
    access,
    playerPatterns: access === 'none' ? await getPlayerFrameOrigins(tab.id) : [],
  };
  const videos = await queryTabVideos(tab.id);
  return { site, videos: !videos.reachable && tab.status === 'loading' ? null : videos };
}

async function initPopup(): Promise<void> {
  const settingsPromise = getSettings();
  const initialInspection = inspectActiveTab(null);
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
  const statusCard = document.getElementById('status-card') as HTMLElement;
  const statusTitle = document.getElementById('status-title') as HTMLElement;
  const statusDetail = document.getElementById('status-detail') as HTMLElement;
  const statusAction = document.getElementById('status-action') as HTMLButtonElement;
  const revokeAccess = document.getElementById('revoke-access') as HTMLButtonElement;
  const enhancementSection = document.getElementById('enhancement-section') as HTMLElement;
  const nativeWarning = document.getElementById('native-warning') as HTMLElement;

  let statusTimer: ReturnType<typeof setTimeout> | undefined;
  const showStatus = (text: string, tone: StatusTone = 'info'): void => {
    status.textContent = text;
    status.dataset.tone = tone;
    clearTimeout(statusTimer);
    if (tone === 'info') statusTimer = setTimeout(() => { status.textContent = ''; }, 3000);
  };

  let activeSite: ActiveSite | null = null;
  let tabVideos: TabVideos | null = null;
  let changingAccess = false;
  let tabInspected = false;
  let pendingAction: PopupStatus['action'] = null;

  const setText = (element: HTMLElement, text: string): void => {
    if (element.textContent !== text) element.textContent = text;
  };

  const renderStatusCard = (): void => {
    enhancementSection.inert = !extensionEnabled.checked;
    if (!tabInspected) return;
    const current = derivePopupStatus({
      enabled: extensionEnabled.checked,
      processing: isProcessingEnabled(mode.value as EnhancementMode),
      site: activeSite,
      tab: tabVideos,
    });
    pendingAction = current.action;
    statusCard.dataset.tone = current.tone;
    setText(statusTitle, current.title);
    setText(statusDetail, current.detail);
    statusAction.hidden = current.action === null;
    statusAction.disabled = changingAccess;
    setText(statusAction, current.action === 'reload'
      ? message('popupReloadAction', 'Reload page')
      : message('allowSiteAccess', 'Allow'));
    revokeAccess.hidden = !extensionEnabled.checked || !activeSite || activeSite.access === 'none';
    revokeAccess.disabled = changingAccess;
    setText(revokeAccess, activeSite?.access === 'broad'
      ? message('removeAllowAllSiteAccess', 'Remove allow-all access')
      : message('removeSiteAccess', 'Remove access'));
  };

  let tabRevision = 0;
  const refreshTab = async (inspection = inspectActiveTab(activeSite)): Promise<void> => {
    const revision = ++tabRevision;
    const inspected = await inspection;
    if (revision !== tabRevision) return;
    activeSite = inspected.site;
    tabVideos = inspected.videos;
    tabInspected = true;
    renderStatusCard();
  };

  const changeSiteAccess = async (change: () => Promise<void>): Promise<void> => {
    changingAccess = true;
    renderStatusCard();
    try {
      await change();
    } catch (error) {
      log.error('[AniWebScale] Could not change site access:', error);
      showStatus(message('siteAccessChangeFailed', 'Could not change site access.'), 'error');
    } finally {
      changingAccess = false;
      renderStatusCard();
      await refreshTab().catch(error => log.warn('[AniWebScale] Could not refresh site access state:', error));
    }
  };

  statusAction.addEventListener('click', () => {
    const selected = activeSite;
    if (!selected) return;
    if (pendingAction === 'reload') {
      tabVideos = null;
      renderStatusCard();
      void chrome.tabs.reload(selected.tabId);
      return;
    }
    void changeSiteAccess(async () => {
      const outcome = await grantSiteAccess({ id: selected.tabId, url: selected.url }, selected.playerPatterns);
      if (outcome === 'denied') showStatus(message('siteAccessNotGranted', 'Site access was not granted.'), 'error');
    });
  });

  revokeAccess.addEventListener('click', () => {
    const selected = activeSite;
    if (!selected) return;
    void changeSiteAccess(async () => {
      if (!await revokeSiteAccess(selected.url)) {
        showStatus(message('siteAccessRemoveFailed', 'Site access was not removed.'), 'error');
      }
    });
  });

  const updateModeControls = createModeUiUpdater({
    mode,
    quality,
    backend,
    realesrganCap,
    description: modeDescription,
    nativeWarning,
    mixedView,
  });
  const updateModeUi = (): void => {
    updateModeControls();
    renderStatusCard();
  };
  enhancementRoot.addEventListener('mixedviewchange', updateModeUi);

  function applyPopupSettings(settings: Partial<Anime4KWebExtSettings>): void {
    const changes: Record<string, chrome.storage.StorageChange> = {};
    for (const [key, value] of Object.entries<unknown>(settings)) changes[key] = { newValue: value };
    syncRenderSettings(changes, { mode, quality, backend, realesrganCap, statistics }, { extensionEnabled });
    updateModeUi();
  }

  applyPopupSettings(await settingsPromise);
  subscribeRenderSettings(applyPopupSettings);

  const pollTab = async (inspection?: ReturnType<typeof inspectActiveTab>): Promise<void> => {
    if (!changingAccess) {
      await refreshTab(inspection).catch(error => log.warn('[AniWebScale] Could not inspect the active tab:', error));
    }
    setTimeout(() => { void pollTab(); }, TAB_REFRESH_INTERVAL_MS);
  };
  void pollTab(initialInspection);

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
      savedNotApplied: message('settingsSavedForNextVideo', 'Saved. Applies to the next video.'),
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
