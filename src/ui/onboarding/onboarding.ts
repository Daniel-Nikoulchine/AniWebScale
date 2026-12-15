import '../common-vars.css';
import '../form-controls.css';
import './onboarding.css';
import type { EnhancementMode, QualityTier, RenderBackend } from '../../types';
import { renderEnhancementSelects, renderEnhancementToggles } from '../enhancement-controls';
import { renderComparePreview } from '../compare-preview';
import { refreshModeUi } from '../mode-ui';
import { DEFAULT_SETTINGS, getSettings } from '../../utils/settings';
import { readTheme, type ThemeMode } from '../../utils/settings-change';
import { themeManager } from '../theme-manager';
import { applySettings } from '../../utils/settings-change';
import { localizeDocument, message, initI18n, setUiLanguage, getUiLanguage, type UiLanguage } from '../i18n';
import { log } from '../../utils/logger';

document.addEventListener('DOMContentLoaded', async () => {
  await initI18n();
  localizeDocument();
  const finish = document.getElementById('finish') as HTMLButtonElement;
  const stored = await getSettings().catch(() => null);
  const enhancementRoot = document.getElementById('enhancement-controls') as HTMLDivElement;
  const controls = renderEnhancementSelects(
    enhancementRoot,
    stored?.mode ?? 'A',
    { includeRealEsrganCap: false, qualityControl: 'segmented', mixedView: true },
  );
  renderComparePreview(document.getElementById('compare-preview') as HTMLDivElement);
  const { mode, quality, backend, description, mixedView } = controls;
  if (stored) {
    quality.value = stored.quality;
    backend.value = stored.backend;
  }
  const toggles = renderEnhancementToggles(
    document.getElementById('enhancement-toggles') as HTMLDivElement,
    { includeStatistics: false },
  );
  const frameGeneration = toggles.frameGeneration;
  const language = document.getElementById('language') as HTMLSelectElement;
  const theme = document.getElementById('theme') as HTMLSelectElement;
  const status = document.getElementById('status') as HTMLDivElement;

  language.value = getUiLanguage();
  language.addEventListener('change', () => {
    void setUiLanguage(language.value as UiLanguage).then(() => {
      localizeDocument();
      refreshModeUi({ mode, quality, backend, frameGeneration, description, mixedView });
    });
  });

  const storedTheme = await chrome.storage.local.get(['theme']);
  const initialTheme: ThemeMode = readTheme(storedTheme);
  themeManager.setTheme(initialTheme);
  theme.value = initialTheme;
  theme.addEventListener('change', () => {
    themeManager.setTheme(theme.value as ThemeMode);
  });

  if (stored) {
    frameGeneration.checked = stored.frameGenerationEnabled;
  }

  const updateModeUi = () => {
    refreshModeUi({ mode, quality, backend, frameGeneration, description, mixedView });
    status.textContent = '';
  };
  enhancementRoot.addEventListener('mixedviewchange', updateModeUi);
  mode.addEventListener('change', updateModeUi);
  quality.addEventListener('change', updateModeUi);
  backend.addEventListener('change', updateModeUi);
  frameGeneration.addEventListener('change', updateModeUi);
  updateModeUi();

  finish.addEventListener('click', async () => {
    finish.disabled = true;
    status.textContent = message('savingSetup', 'Saving setup...');
    const update = {
      mode: mode.value as EnhancementMode,
      quality: quality.value as QualityTier,
      backend: backend.value as RenderBackend,
      statsEnabled: DEFAULT_SETTINGS.statsEnabled,
      frameGenerationEnabled: frameGeneration.checked,
    };
    const result = await applySettings(update, {
      local: {
        hasCompletedOnboarding: true,
        siteAccessModelAcknowledged: true,
      },
    }).catch(() => 'failed' as const);
    if (result === 'failed') {
      log.error('[AniWebScale] Setup failed.');
      status.textContent = message('setupSaveFailed', 'Setup could not be saved.');
      finish.disabled = false;
      return;
    }
    status.textContent = message('setupComplete', 'Setup complete. You can close this tab.');
    finish.textContent = message('done', 'Done');
  });

});
