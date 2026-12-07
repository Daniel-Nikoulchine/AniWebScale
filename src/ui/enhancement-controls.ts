import type { EnhancementMode } from '../types';
import { populateModeSelect } from './mode-select';
import { message } from './i18n';

export interface EnhancementSelects {
  mode: HTMLSelectElement;
  quality: HTMLSelectElement;
  backend: HTMLSelectElement;
  realesrganCap?: HTMLSelectElement;
  profile: HTMLSelectElement;
  advanced: HTMLDetailsElement;
}

export interface ToggleSpec {
  id: string;
  titleKey: string;
  titleFallback: string;
  descriptionKey?: string;
  descriptionFallback?: string;
  compact?: boolean;
}

type SelectOption = { value: string; key: string; fallback: string };

const QUALITY_OPTIONS: readonly SelectOption[] = [
  { value: 'M', key: 'qualityTierMedium', fallback: 'Medium' },
  { value: 'VL', key: 'qualityTierVeryLarge', fallback: 'Very Large' },
  { value: 'UL', key: 'qualityTierUltraLarge', fallback: 'Ultra Large' },
];

const BACKEND_OPTIONS: readonly SelectOption[] = [
  { value: 'auto', key: 'backendAuto', fallback: 'Auto' },
  { value: 'webgpu', key: 'backendWebGpu', fallback: 'WebGPU (hardware acceleration required)' },
  { value: 'native', key: 'backendNative', fallback: 'Native Windows renderer (hardware acceleration off)' },
];

const REALESRGAN_CAP_OPTIONS: readonly SelectOption[] = [
  { value: '480', key: 'realesrganCap480', fallback: '480p · Maximum detail' },
  { value: '432', key: 'realesrganCap432', fallback: '432p · Balanced' },
  { value: '405', key: 'realesrganCap405', fallback: '405p · Faster' },
  { value: '360', key: 'realesrganCap360', fallback: '360p · Lowest load' },
];

const QUICK_PROFILES = {
  standard: { mode: 'A', quality: 'M' },
  soft: { mode: 'B', quality: 'M' },
  denoise: { mode: 'C', quality: 'M' },
} as const;

const PROFILE_OPTIONS: readonly SelectOption[] = [
  { value: 'standard', key: 'profileStandard', fallback: 'Standard' },
  { value: 'soft', key: 'profileSoft', fallback: 'Soft contours' },
  { value: 'denoise', key: 'profileDenoise', fallback: 'Denoise' },
  { value: 'custom', key: 'profileCustom', fallback: 'Custom / advanced' },
];

export function syncQuickProfile(controls: Pick<EnhancementSelects, 'mode' | 'quality' | 'profile' | 'advanced'>): void {
  const match = Object.entries(QUICK_PROFILES).find(([, preset]) => (
    preset.mode === controls.mode.value && preset.quality === controls.quality.value
  ));
  controls.profile.value = match?.[0] ?? 'custom';
  if (!match) controls.advanced.open = true;
}

function createSelectField(
  labelKey: string,
  labelFallback: string,
  id: string,
  options: readonly SelectOption[],
): { label: HTMLLabelElement; select: HTMLSelectElement } {
  const label = document.createElement('label');
  const title = document.createElement('span');
  title.dataset.i18n = labelKey;
  title.textContent = message(labelKey, labelFallback);

  const select = document.createElement('select');
  select.id = id;
  select.className = 'ui-select';
  for (const optionData of options) {
    const option = document.createElement('option');
    option.value = optionData.value;
    option.dataset.i18n = optionData.key;
    option.textContent = message(optionData.key, optionData.fallback);
    select.appendChild(option);
  }

  label.append(title, select);
  return { label, select };
}

function updateSelectLabels(select: HTMLSelectElement): void {
  select.querySelectorAll<HTMLOptionElement>('[data-i18n]').forEach(option => {
    option.textContent = message(option.dataset.i18n || '', option.textContent || '');
  });
  const label = select.parentElement?.querySelector<HTMLElement>(':scope > span[data-i18n]');
  if (label) label.textContent = message(label.dataset.i18n || '', label.textContent || '');
}

export function refreshEnhancementControlLabels(controls: EnhancementSelects): void {
  updateSelectLabels(controls.profile);
  updateSelectLabels(controls.quality);
  updateSelectLabels(controls.backend);
  if (controls.realesrganCap) updateSelectLabels(controls.realesrganCap);
  populateModeSelect(controls.mode, controls.mode.value);
}

export function renderEnhancementSelects(
  root: HTMLElement,
  requestedMode: EnhancementMode = 'A',
  options: { includeRealEsrganCap?: boolean } = {},
): EnhancementSelects {
  root.replaceChildren();

  const { label: profileLabel, select: profile } = createSelectField('quickProfile', 'Profile', 'quick-profile', PROFILE_OPTIONS);
  profileLabel.className = 'quick-profile-field';
  const advanced = document.createElement('details');
  advanced.className = 'enhancement-advanced';
  const summary = document.createElement('summary');
  summary.dataset.i18n = 'advancedControls';
  summary.textContent = message('advancedControls', 'Advanced');
  const advancedFields = document.createElement('div');
  advancedFields.className = 'enhancement-advanced-grid';
  advanced.append(summary, advancedFields);
  root.append(profileLabel, advanced);

  const modeLabel = document.createElement('label');
  modeLabel.className = 'mode-select-field';
  const modeTitle = document.createElement('span');
  modeTitle.dataset.i18n = 'enhancementMode';
  modeTitle.textContent = message('enhancementMode', 'Enhancement mode');
  const mode = document.createElement('select');
  mode.id = 'mode';
  mode.className = 'ui-select';
  modeLabel.append(modeTitle, mode);
  populateModeSelect(mode, requestedMode);

  const { label: qualityLabel, select: quality } = createSelectField('quality', 'Quality', 'quality', QUALITY_OPTIONS);
  const { label: backendLabel, select: backend } = createSelectField('backend', 'Backend', 'backend', BACKEND_OPTIONS);

  advancedFields.append(modeLabel, qualityLabel, backendLabel);
  const controls: EnhancementSelects = { mode, quality, backend, profile, advanced };
  const sync = () => syncQuickProfile(controls);
  mode.addEventListener('change', sync);
  quality.addEventListener('change', sync);
  profile.addEventListener('change', () => {
    const preset = Object.entries(QUICK_PROFILES).find(([key]) => key === profile.value)?.[1];
    if (!preset) { advanced.open = true; return; }
    mode.value = preset.mode;
    mode.dispatchEvent(new Event('change', { bubbles: true }));
  });
  sync();
  if (options.includeRealEsrganCap === false) return controls;
  const { label: capLabel, select: realesrganCap } = createSelectField(
    'realesrganCap', 'Real-ESRGAN detail', 'realesrgan-cap', REALESRGAN_CAP_OPTIONS,
  );
  advancedFields.append(capLabel);
  return { ...controls, realesrganCap };
}

export function renderToggle(root: HTMLElement, spec: ToggleSpec): HTMLInputElement {
  const label = document.createElement('label');
  label.className = spec.compact ? 'ui-toggle ui-toggle-compact' : 'ui-toggle';

  const input = document.createElement('input');
  input.id = spec.id;
  input.type = 'checkbox';

  const control = document.createElement('span');
  control.className = 'check-control';

  const content = document.createElement('span');
  const title = document.createElement('strong');
  title.dataset.i18n = spec.titleKey;
  title.textContent = message(spec.titleKey, spec.titleFallback);
  content.appendChild(title);

  if (spec.descriptionFallback !== undefined) {
    const description = document.createElement('small');
    if (spec.descriptionKey) description.dataset.i18n = spec.descriptionKey;
    if (spec.id === 'frame-generation') description.id = 'frame-generation-description';
    description.textContent = message(spec.descriptionKey || '', spec.descriptionFallback);
    content.appendChild(description);
  }

  label.append(input, control, content);
  root.appendChild(label);
  return input;
}

export function renderEnhancementToggles(
  root: HTMLElement,
  options: { includeStatistics: boolean; compact?: boolean },
): { frameGeneration: HTMLInputElement; statistics?: HTMLInputElement } {
  root.replaceChildren();
  const frameGeneration = renderToggle(root, {
    id: 'frame-generation',
    titleKey: 'frameGeneration',
    titleFallback: 'Frame generation',
    descriptionKey: 'frameMotion2xEvenOff',
    descriptionFallback: 'Motion-aware 2x, even while enhancement is off.',
    compact: options.compact,
  });

  if (!options.includeStatistics) return { frameGeneration };

  const statistics = renderToggle(root, {
    id: 'statistics',
    titleKey: 'liveStatistics',
    titleFallback: 'Live statistics',
    descriptionFallback: 'FPS, timing and dropped frames',
    compact: options.compact,
  });
  return { frameGeneration, statistics };
}
