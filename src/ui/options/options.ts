import { errorMessage } from '../../shared/error-message';
import '../common-vars.css';
import '../form-controls.css';
import './options.css';
import { applySettings } from '../../utils/settings-change';
import { getSettings, DEFAULT_SETTINGS } from '../../utils/settings';
import {
  DEFAULT_THEME,
  DEFAULT_UI_LANGUAGE,
  isThemeMode,
  readTheme,
  readUiLanguage,
  readVerboseLogging,
} from '../../utils/settings-change';
import { themeManager, type ThemeMode } from '../theme-manager';
import { renderEnhancementSelects, renderToggle } from '../enhancement-controls';
import { renderComparePreview } from '../compare-preview';
import { createModeUiUpdater } from '../mode-ui';
import { createSettingsController, syncRenderSettings } from '../settings-controller';
import { containsRenderSettingChange } from '../../utils/settings-change';
import { log } from '../../utils/logger';

import { localizeDocument, message, initI18n, setUiLanguage, getUiLanguage, type UiLanguage } from '../i18n';
import { createPermissionController } from './permissions';
import {
  AVAILABLE_LABEL,
  CHECKING_LABEL,
  UNAVAILABLE_LABEL,
  renderSystemStatus,
  runWebGpuTestRender,
  copyText,
  setBadge,
  type CapabilityStatus,
} from './diagnostics';
import { buildDiagnosticsText } from './diagnostics';
import { queryTabVideos } from '../tab-videos';
import { parseHttpOrigin } from '../../shared/runtime-messages';
import type { NativeHostKind } from './diagnostics';
import { requestNativeMessagingPermission } from '../../native/client';


let statusTimer: ReturnType<typeof setTimeout> | undefined;

function showStatus(text: string): void {
  const status = document.getElementById('status') as HTMLDivElement;
  status.textContent = text;
  clearTimeout(statusTimer);
  statusTimer = setTimeout(() => { status.textContent = ''; }, 3000);
}


async function initOptions(): Promise<void> {
  await initI18n();
  localizeDocument();
  const controls = renderEnhancementSelects(
    document.getElementById('enhancement-controls') as HTMLDivElement,
    'A',
    { qualityControl: 'segmented', includeStatistics: true },
  );
  renderComparePreview(document.getElementById('compare-preview') as HTMLDivElement);
  const { mode, quality, backend, realesrganCap, description, statistics: statisticsToggle } = controls;
  const statistics = statisticsToggle as HTMLInputElement;
  renderToggle(document.getElementById('verbose-logging-toggle') as HTMLDivElement, {
    id: 'verbose-logging',
    titleKey: 'enableVerboseLogging',
    titleFallback: 'Enable verbose logging',
    descriptionKey: 'verboseLoggingHint',
    descriptionFallback: 'Logs stash, pipeline and renderer events to the DevTools console.',
  });
  const verboseLogging = document.getElementById('verbose-logging') as HTMLInputElement;
  const theme = document.getElementById('theme') as HTMLSelectElement;
  const uiLanguage = document.getElementById('language') as HTMLSelectElement;
  const themeToggle = document.getElementById('theme-toggle') as HTMLButtonElement;
  const version = document.getElementById('version') as HTMLSpanElement;
  const resetSettings = document.getElementById('reset-settings') as HTMLButtonElement;
  const testRender = document.getElementById('test-render') as HTMLButtonElement;
  const copyDiagnostics = document.getElementById('copy-diagnostics') as HTMLButtonElement;
  let webgpuStatus: 'available' | 'unavailable' = 'unavailable';
  let systemStatusPromise: Promise<Awaited<ReturnType<typeof renderSystemStatus>>> | null = null;
  let nativeStatus: CapabilityStatus = 'unavailable';
  let nativeKind: NativeHostKind = 'unavailable';
  const diagnosticsTab = document.getElementById('diagnostics-tab') as HTMLSelectElement;
  let diagnosticTabs: chrome.tabs.Tab[] = [];
  const populateDiagnosticTabs = async (): Promise<void> => {
    const tabs = (await chrome.tabs.query({}).catch(() => []) as chrome.tabs.Tab[])
      .filter(tab => tab.id !== undefined && parseHttpOrigin(tab.url));
    diagnosticTabs = tabs;
    diagnosticsTab.textContent = '';
    for (const tab of tabs) {
      const option = document.createElement('option');
      option.value = String(tab.id);
      option.textContent = parseHttpOrigin(tab.url);
      diagnosticsTab.append(option);
    }
    if (!tabs.length) {
      const placeholder = new Option(message('diagnosticsNoTabs', 'No accessible video tab'), '');
      placeholder.dataset.i18n = 'diagnosticsNoTabs';
      diagnosticsTab.append(placeholder);
      diagnosticsTab.disabled = true;
    } else {
      diagnosticsTab.disabled = false;
    }
  };
  const permissionController = createPermissionController(showStatus);
  const { renderWebsitePermissions, renderNativePermissions, relocalizePermissions } = permissionController;

  const [storedLocal, settings] = await Promise.all([
    chrome.storage.local.get(['theme', 'verboseLogging', 'uiLanguage']),
    getSettings(),
  ]);
  const initialTheme: ThemeMode = readTheme(storedLocal);
  themeManager.applyStoredTheme(initialTheme);
  verboseLogging.checked = readVerboseLogging(storedLocal);
  version.textContent = chrome.runtime.getManifest().version;
  mode.value = settings.mode;
  quality.value = settings.quality;
  backend.value = settings.backend;
  if (realesrganCap) realesrganCap.value = String(settings.realesrganCapHeight);
  statistics.checked = settings.statsEnabled;
  theme.value = initialTheme;
  uiLanguage.value = getUiLanguage();
  void populateDiagnosticTabs();

  uiLanguage.addEventListener('change', () => {
    void setUiLanguage(uiLanguage.value as UiLanguage).then(() => {
      refreshLocalizedContent();
    });
  });

  const refreshThemeUi = () => {
    const effectiveTheme = themeManager.getEffectiveTheme();
    document.querySelector('meta[name="theme-color"]')?.setAttribute(
      'content',
      effectiveTheme === 'dark' ? '#20263a' : '#fffaf3',
    );
    themeToggle.setAttribute('aria-label', effectiveTheme === 'dark'
      ? message('switchLightTheme', 'Switch to light theme')
      : message('switchDarkTheme', 'Switch to dark theme'));
  };
  refreshThemeUi();
  themeToggle.addEventListener('click', () => {
    const nextTheme: ThemeMode = themeManager.getEffectiveTheme() === 'dark' ? 'light' : 'dark';
    themeManager.setTheme(nextTheme);
    theme.value = nextTheme;
    refreshThemeUi();
    showStatus(message('settingsSaved', 'Settings saved.'));
  });
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', refreshThemeUi);


  const navLinks = Array.from(document.querySelectorAll<HTMLAnchorElement>('#settings-nav a'));
  const sectionIds = ['enhancement', 'permissions', 'appearance', 'diagnostics'];
  let navFrame: number | null = null;
  let activeSectionId: string | null = null;
  function updateNavActive(): void {
    const atBottom = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 2;
    let activeId = sectionIds[0]!;
    for (const id of sectionIds) {
      const el = document.getElementById(id);
      if (el && (atBottom || el.getBoundingClientRect().top <= 16)) activeId = id;
    }
    if (activeId === activeSectionId) return;
    activeSectionId = activeId;
    for (const link of navLinks) {
      const isActive = link.getAttribute('href') === `#${activeId}`;
      link.classList.toggle('active', isActive);
      if (isActive) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    }
  }
  function scheduleNavUpdate(): void {
    if (navFrame !== null) return;
    navFrame = window.requestAnimationFrame(() => {
      navFrame = null;
      updateNavActive();
    });
  }
  window.addEventListener('scroll', scheduleNavUpdate, { passive: true });
  window.addEventListener('resize', scheduleNavUpdate, { passive: true });
  updateNavActive();

  const updateModeUi = createModeUiUpdater({
    mode,
    quality,
    backend,
    realesrganCap,
    description,
  });
  const settingsController = createSettingsController({
    controls: { mode, quality, backend, realesrganCap, statistics },
    additionalControls: [verboseLogging],
    getLocalSettings: () => ({ verboseLogging: verboseLogging.checked }),
    onChange: updateModeUi,
    showStatus,
    messages: () => ({
      saving: message('saving', 'Saving...'),
      applied: message('settingsSaved', 'Settings saved.'),
      savedNotApplied: message('optionsSavedNotApplied', 'Settings saved, but could not be applied. Reload the video tab.'),
      failed: message('settingsSaveFailed', 'Could not save settings.'),
    }),
  });

  updateModeUi();

  backend.addEventListener('change', () => {
    if (backend.value !== 'native') return;
    void requestNativeMessagingPermission().then(granted => {
      if (!granted) return;
      void ensureSystemStatus(true);
    });
  });

  const refreshLocalizedContent = (): void => {
    localizeDocument();
    refreshThemeUi();
    updateModeUi();
    relocalizePermissions();
  };

  theme.addEventListener('change', () => {
    themeManager.setTheme(theme.value as ThemeMode);
    refreshThemeUi();
    showStatus(message('settingsSaved', 'Settings saved.'));
  });



  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    const renderChanged = containsRenderSettingChange(changes);
    if (syncRenderSettings(changes, { mode, quality, backend, realesrganCap, statistics }, { verboseLogging })) updateModeUi();
    else if (renderChanged) updateModeUi();
    if (isThemeMode(changes.theme?.newValue)
      && theme.value !== changes.theme.newValue) {
      theme.value = changes.theme.newValue;
      themeManager.setTheme(changes.theme.newValue);
      refreshThemeUi();
    }
    if ('anime4kNativeConsentByOrigin' in changes) {
      void renderNativePermissions();
    }
  });

  chrome.permissions.onAdded.addListener((permissions) => {
    if (permissions.origins?.length) void renderWebsitePermissions();
  });
  chrome.permissions.onRemoved.addListener((permissions) => {
    if (permissions.origins?.length) void renderWebsitePermissions();
  });


  async function refreshFromStorage(): Promise<void> {
    const [current, storedLocal] = await Promise.all([
      getSettings().catch(() => null),
      chrome.storage.local.get(['theme', 'verboseLogging', 'uiLanguage']).catch(() => null),
    ]);
    if (current) {
      const changes: Record<string, chrome.storage.StorageChange> = {
        mode: { newValue: current.mode },
        quality: { newValue: current.quality },
        backend: { newValue: current.backend },
        realesrganCapHeight: { newValue: current.realesrganCapHeight },
        statsEnabled: { newValue: current.statsEnabled },
      };
      syncRenderSettings(
        changes,
        { mode, quality, backend, realesrganCap, statistics },
        { verboseLogging },
      );
    }
    if (storedLocal) {
      verboseLogging.checked = readVerboseLogging(storedLocal);
      const currentTheme = readTheme(storedLocal);
      theme.value = currentTheme;
      themeManager.setTheme(currentTheme);
      uiLanguage.value = readUiLanguage(storedLocal);
    }
    refreshLocalizedContent();
  }

  resetSettings.addEventListener('click', async () => {
    if (!window.confirm(message('resetConfirm', 'Reset all settings to defaults?'))) return;
    const result = await applySettings(DEFAULT_SETTINGS, { local: { verboseLogging: false } })
      .catch(() => 'failed' as const);
    if (result === 'failed') {
      await refreshFromStorage();
      showStatus(message('settingsSaveFailed', 'Could not save settings.'));
      return;
    }
    themeManager.setTheme(DEFAULT_THEME);
    await setUiLanguage(DEFAULT_UI_LANGUAGE).catch(() => undefined);
    await refreshFromStorage();
    if (result === 'saved-not-applied') {
      showStatus(message('optionsSavedNotApplied', 'Settings saved, but could not be applied. Reload the video tab.'));
    } else showStatus(message('settingsReset', 'Settings reset to defaults.'));
  });


  testRender.addEventListener('click', async () => {
    testRender.disabled = true;
    try {
      const badge = document.getElementById('webgpu-status') as HTMLSpanElement;
      setBadge(badge, CHECKING_LABEL, null);
      const ok = await runWebGpuTestRender();
      webgpuStatus = ok ? 'available' : 'unavailable';
      setBadge(badge, ok ? AVAILABLE_LABEL : UNAVAILABLE_LABEL, ok);
      showStatus(ok
        ? message('testRenderPassed', 'Test render succeeded. WebGPU can render here.')
        : message('testRenderFailed', 'Test render failed. WebGPU cannot render on this browser.'));
    } finally {
      testRender.disabled = false;
    }
  });

  copyDiagnostics.addEventListener('click', async () => {
    await ensureSystemStatus().catch(() => undefined);
    const selectedTab = diagnosticTabs.find(tab => String(tab.id) === diagnosticsTab.value);
    const videos = selectedTab?.id !== undefined ? (await queryTabVideos(selectedTab.id)).videos : [];
    const currentSettings = await getSettings();
    const ok = await copyText(buildDiagnosticsText({
      version: version.textContent ?? chrome.runtime.getManifest().version,
      platform: navigator.platform || 'unknown',
      userAgent: navigator.userAgent,
      webgpu: webgpuStatus,
      native: nativeStatus,
      theme: theme.value,
      nativeKind, settings: currentSettings, site: parseHttpOrigin(selectedTab?.url), videos,
    }));
    showStatus(ok
      ? message('diagnosticsCopied', 'Diagnostics copied to clipboard.')
      : message('diagnosticsCopyFailed', 'Could not copy diagnostics.'));
  });


  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      void settingsController.saveNow();
    }
  });


  function ensureSystemStatus(force = false): Promise<Awaited<ReturnType<typeof renderSystemStatus>>> {
    if (force) systemStatusPromise = null;
    if (!systemStatusPromise) {
      systemStatusPromise = renderSystemStatus().then(systemStatus => {
        webgpuStatus = systemStatus.webgpu;
        nativeStatus = systemStatus.native;
        nativeKind = systemStatus.nativeKind;
        return systemStatus;
      });
    }
    return systemStatusPromise;
  }
  const diagnosticsSection = document.getElementById('diagnostics');
  if (diagnosticsSection && typeof IntersectionObserver !== 'undefined') {
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      observer.disconnect();
      void ensureSystemStatus();
    });
    observer.observe(diagnosticsSection);
    document.querySelector('#settings-nav a[href="#diagnostics"]')?.addEventListener('click', () => {
      void ensureSystemStatus();
    });
  } else {
    void ensureSystemStatus();
  }
  await Promise.all([
    renderWebsitePermissions(),
    renderNativePermissions(),
  ]);
}

document.addEventListener('DOMContentLoaded', () => {
  initOptions().catch(error => {
    log.error('[Anime4K] options init failed:', error);
    showStatus(`Init failed: ${errorMessage(error)}`);
  });
});
