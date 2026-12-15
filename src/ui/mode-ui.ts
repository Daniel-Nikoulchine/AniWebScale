import type { EnhancementMode } from '../types';
import { isProcessingEnabled, isQualityTier, modeUsesQuality } from '../shared/presets';
import { renderModeDescription } from './mode-select';
import { profileForSettings, syncProfileSegments, syncQualitySegments, type MixedViewControls } from './enhancement-controls';
import { message } from './i18n';

interface ModeUiElements {
  mode: HTMLSelectElement;
  quality: HTMLSelectElement;
  backend: HTMLSelectElement;
  realesrganCap?: HTMLSelectElement | undefined;
  frameGeneration: HTMLInputElement;
  description?: HTMLElement;
  mixedView?: MixedViewControls | undefined;
  nativeWarning?: HTMLElement;
  compatibilityHint?: HTMLElement;
}

export function createModeUiUpdater(elements: ModeUiElements): () => void {
  return () => {
    refreshModeUi(elements);
  };
}

export function refreshModeUi(elements: ModeUiElements): void {
  if (!Array.from(elements.backend.options).some(option => option.value === elements.backend.value)) {
    elements.backend.value = 'auto';
  }
  const selectedMode = elements.mode.value as EnhancementMode;
  const processingDisabled = !isProcessingEnabled(
    selectedMode,
    elements.frameGeneration.checked,
  );

  elements.quality.disabled = !modeUsesQuality(selectedMode);
  syncQualitySegments(elements.quality);
  const qualityLabel = elements.quality.closest('label');
  if (qualityLabel instanceof HTMLElement) {
    qualityLabel.style.display = modeUsesQuality(selectedMode) ? '' : 'none';
  }
  elements.backend.disabled = processingDisabled;
  const capLabel = elements.realesrganCap?.closest('label');
  const backendLabel = elements.backend.closest('label');
  if (elements.realesrganCap && capLabel instanceof HTMLElement) {
    const show = selectedMode === 'REALESRGAN';
    capLabel.style.display = show ? '' : 'none';
    elements.realesrganCap.disabled = !show;
    if (backendLabel instanceof HTMLElement) {
      capLabel.style.order = show ? '1' : '';
      backendLabel.style.order = show ? '2' : '';
    }
  }

  const selectedQuality = isQualityTier(elements.quality.value) ? elements.quality.value : 'M';
  if (elements.description) {
    renderModeDescription(selectedMode, elements.description, selectedQuality);
  }
  if (elements.mixedView) {
    syncProfileSegments(elements.mixedView.profileButtons, selectedMode, selectedQuality);
    if (!elements.mixedView.isAdvanced()
      && profileForSettings(selectedMode, selectedQuality) === null
      && elements.description) {
      elements.description.textContent = message(
        'profileCustomDescription',
        'Custom setting from Advanced. Choose a profile here or keep your setting.',
      );
    }
  }
  if (elements.nativeWarning) {
    elements.nativeWarning.style.display = !processingDisabled
      && elements.backend.value === 'native'
      ? ''
      : 'none';
  }
  if (elements.compatibilityHint) {
    const intensive = elements.frameGeneration.checked;
    elements.compatibilityHint.hidden = !intensive;
    elements.compatibilityHint.textContent = intensive
      ? elements.compatibilityHint.dataset.message || ''
      : '';
  }
}
