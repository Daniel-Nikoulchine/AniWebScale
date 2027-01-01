import type { Anime4KMode, EnhancementMode, QualityTier } from '../types';
import {
  AI_UPSCALE_MODES,
  isEnhancementMode,
} from '../shared/presets';
import { message } from './i18n';

interface ModePresentation {
  optionKey: string;
  optionLabel: string;
  descriptionKey: string;
  description: string;
}

export const MODE_PRESENTATIONS: Record<EnhancementMode, ModePresentation> = {
  OFF: { optionKey: 'modeOffOption', optionLabel: 'Off', descriptionKey: 'modeOffDescription', description: 'Disables image enhancement.' },
  A: { optionKey: 'modeAOption', optionLabel: 'Anime4K A · Balanced', descriptionKey: 'modeADescription', description: 'Good all-rounder for most anime. Sharpens lines and upscales 2x.' },
  B: { optionKey: 'modeBOption', optionLabel: 'Anime4K B · Soft restore', descriptionKey: 'modeBDescription', description: 'Softer restoration before Anime4K CNN 2x upscaling reduces ringing on blurry or compressed video.' },
  C: { optionKey: 'modeCOption', optionLabel: 'Anime4K C · Denoise', descriptionKey: 'modeCDescription', description: 'Denoises and upscales 2x in one Anime4K CNN pass. Best suited to visibly noisy animation.' },
  AA: { optionKey: 'modeAaOption', optionLabel: 'Anime4K A+A · Strong', descriptionKey: 'modeAaDescription', description: 'Most detail. Two passes, up to 4x. Heavy on the GPU.' },
  BB: { optionKey: 'modeBbOption', optionLabel: 'Anime4K B+B · Double soft', descriptionKey: 'modeBbDescription', description: 'Runs the softer Anime4K B chain twice for blurry sources and up to 4x scaling.' },
  CA: { optionKey: 'modeCaOption', optionLabel: 'Anime4K C+A · Denoise+Restore', descriptionKey: 'modeCaDescription', description: 'Denoises and upscales first, then restores and can upscale again, up to 4x.' },
  REALESRGAN: { optionKey: 'modeRealEsrganOption', optionLabel: 'Real-ESRGAN · Max detail', descriptionKey: 'modeRealEsrganDescription', description: 'AI upscaler, fixed 4x. Rebuilds detail from low-resolution sources. Very heavy on the GPU.' },
};

const SINGLE_PASS_MODES: readonly Anime4KMode[] = ['A', 'B', 'C'];
const DOUBLE_PASS_MODES: readonly Anime4KMode[] = ['AA', 'BB', 'CA'];

function optionFor(mode: EnhancementMode): HTMLOptionElement {
  const option = document.createElement('option');
  option.value = mode;
  const presentation = MODE_PRESENTATIONS[mode];
  option.dataset.i18n = presentation.optionKey;
  option.dataset.i18nTitle = presentation.descriptionKey;
  option.textContent = message(presentation.optionKey, presentation.optionLabel);
  option.title = message(presentation.descriptionKey, presentation.description);
  return option;
}

function group(
  labelKey: string,
  labelFallback: string,
  modes: readonly EnhancementMode[],
): HTMLOptGroupElement {
  const element = document.createElement('optgroup');
  element.dataset.i18n = labelKey;
  element.label = message(labelKey, labelFallback);
  element.append(...modes.map(optionFor));
  return element;
}

export function populateModeSelect(
  select: HTMLSelectElement,
  requestedMode: unknown = 'A',
): EnhancementMode {
  const mode = isEnhancementMode(requestedMode) ? requestedMode : 'A';
  select.replaceChildren(
    optionFor('OFF'),
    group('anime4kSingleGroup', 'Anime4K single pass', SINGLE_PASS_MODES),
    group('anime4kDoubleGroup', 'Anime4K double pass', DOUBLE_PASS_MODES),
    group('aiModeGroup', 'AI upscaling | GPU intensive', AI_UPSCALE_MODES),
  );
  select.value = mode;
  return mode;
}

function profileDescription(mode: EnhancementMode, quality: QualityTier): string | null {
  if (mode === 'A' && quality === 'M') {
    return message('profileBalancedDescription', 'Good all-rounder for most anime. Sharpens lines and upscales 2x. Light on the GPU.');
  }
  if (mode === 'AA' && quality === 'VL') {
    return message('profileStrongDescription', 'Most detail. Two passes, up to 4x. Heavy on the GPU.');
  }
  if (mode === 'REALESRGAN') {
    return message('profileAiDescription', 'AI upscaler, fixed 4x. Rebuilds detail from low-resolution sources. Very heavy on the GPU.');
  }
  return null;
}

export function renderModeDescription(
  mode: EnhancementMode,
  description: HTMLElement,
  quality: QualityTier = 'M',
): void {
  const presentation = MODE_PRESENTATIONS[mode];
  description.textContent = profileDescription(mode, quality)
    ?? message(presentation.descriptionKey, presentation.description);
}
