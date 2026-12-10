import type { Anime4KMode, EnhancementMode, QualityTier } from '../types';
import {
  AI_UPSCALE_MODES,
  isAnime4KMode,
  isEnhancementMode,
  lowerQualityTier,
} from '../shared/presets';
import { message } from './i18n';

interface ModePresentation {
  optionKey: string;
  optionLabel: string;
  descriptionKey: string;
  description: string;
}

export const MODE_PRESENTATIONS: Record<EnhancementMode, ModePresentation> = {
  OFF: { optionKey: 'modeOffOption', optionLabel: 'Off', descriptionKey: 'modeOffDescription', description: 'Disables image enhancement. Frame generation can still be enabled separately.' },
  A: { optionKey: 'modeAOption', optionLabel: 'Anime4K A · Balanced', descriptionKey: 'modeADescription', description: 'Restores line detail, then applies Anime4K CNN 2x upscaling. The balanced default for most anime.' },
  B: { optionKey: 'modeBOption', optionLabel: 'Anime4K B · Soft restore', descriptionKey: 'modeBDescription', description: 'Softer restoration before Anime4K CNN 2x upscaling reduces ringing on blurry or compressed video.' },
  C: { optionKey: 'modeCOption', optionLabel: 'Anime4K C · Denoise', descriptionKey: 'modeCDescription', description: 'Denoises and upscales 2x in one Anime4K CNN pass. Best suited to visibly noisy animation.' },
  AA: { optionKey: 'modeAaOption', optionLabel: 'Anime4K A+A · Strong', descriptionKey: 'modeAaDescription', description: 'Runs the Anime4K A restoration chain twice for stronger detail and up to 4x scaling.' },
  BB: { optionKey: 'modeBbOption', optionLabel: 'Anime4K B+B · Double soft', descriptionKey: 'modeBbDescription', description: 'Runs the softer Anime4K B chain twice for blurry sources and up to 4x scaling.' },
  CA: { optionKey: 'modeCaOption', optionLabel: 'Anime4K C+A · Denoise+Restore', descriptionKey: 'modeCaDescription', description: 'Denoises and upscales first, then restores and can upscale again, up to 4x.' },
  AA_FAST: { optionKey: 'modeAaFastOption', optionLabel: 'Anime4K A+A · Fast', descriptionKey: 'modeAaFastDescription', description: 'Runs the Anime4K A restoration chain twice; the second restoration and upscale run one quality tier lower for higher frame rates.' },
  BB_FAST: { optionKey: 'modeBbFastOption', optionLabel: 'Anime4K B+B · Fast', descriptionKey: 'modeBbFastDescription', description: 'Runs the softer Anime4K B restoration chain twice; the second restoration and upscale run one quality tier lower for higher frame rates.' },
  CA_FAST: { optionKey: 'modeCaFastOption', optionLabel: 'Anime4K C+A · Fast', descriptionKey: 'modeCaFastDescription', description: 'Denoises and upscales first, then restores and upscales again one quality tier lower for higher frame rates.' },
  REALESRGAN: { optionKey: 'modeRealEsrganOption', optionLabel: 'Real-ESRGAN · Max detail', descriptionKey: 'modeRealEsrganDescription', description: 'Fixed 4x ESRGAN-style network trained on anime video; best detail at the cost of very high GPU load. Intended for SD sources.' },
};

const SINGLE_PASS_MODES: readonly Anime4KMode[] = ['A', 'B', 'C'];
const DOUBLE_FULL_MODES: readonly Anime4KMode[] = ['AA', 'BB', 'CA'];
const DOUBLE_FAST_MODES: readonly Anime4KMode[] = ['AA_FAST', 'BB_FAST', 'CA_FAST'];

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
    group('anime4kDoubleFullGroup', 'Anime4K double pass, full quality', DOUBLE_FULL_MODES),
    group('anime4kDoubleFastGroup', 'Anime4K double pass, faster second pass', DOUBLE_FAST_MODES),
    group('aiModeGroup', 'AI upscaling | GPU intensive', AI_UPSCALE_MODES),
  );
  select.value = mode;
  return mode;
}

function isDoubleMode(mode: EnhancementMode): boolean {
  switch (mode) {
    case 'AA':
    case 'BB':
    case 'CA':
    case 'AA_FAST':
    case 'BB_FAST':
    case 'CA_FAST':
      return true;
    default:
      return false;
  }
}

function qualitySummary(mode: EnhancementMode, quality: QualityTier): string {
  if (!isAnime4KMode(mode)) return '';
  if (DOUBLE_FULL_MODES.includes(mode)) {
    return message('modeSummaryDoubleFull', 'Both passes {quality}.', { quality });
  }
  if (DOUBLE_FAST_MODES.includes(mode)) {
    return message('modeSummaryDoubleFast', 'Pass 1 {first}, pass 2 {second}.', {
      first: quality,
      second: lowerQualityTier(quality),
    });
  }
  return message('modeSummaryTier', 'Quality {quality}.', { quality });
}

export function renderModeDescription(
  mode: EnhancementMode,
  description: HTMLElement,
  quality: QualityTier = 'M',
): void {
  const presentation = MODE_PRESENTATIONS[mode];
  const summary = qualitySummary(mode, quality);
  const warning = isDoubleMode(mode) && quality === 'UL'
    ? message('modeSummaryUlWarning', 'Ultra Large needs a strong GPU. 24 FPS is not guaranteed.')
    : '';
  description.textContent = [
    message(presentation.descriptionKey, presentation.description),
    summary,
    warning,
  ].filter(Boolean).join(' ');
}
