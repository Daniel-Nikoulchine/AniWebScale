import type { EnhancementMode } from '../types';
import { isWindowsPlatform } from '../shared/backend-selection';
import { populateModeSelect } from './mode-select';
import { message } from './i18n';

interface EnhancementSelects {
  mode: HTMLSelectElement;
  quality: HTMLSelectElement;
  backend: HTMLSelectElement;
  description: HTMLParagraphElement;
  realesrganCap?: HTMLSelectElement;
}

interface ToggleSpec {
  id: string;
  titleKey: string;
  titleFallback: string;
  descriptionKey?: string;
  descriptionFallback?: string;
  compact?: boolean | undefined;
}

type SelectOption = { value: string; key: string; fallback: string };

const QUALITY_OPTIONS: readonly SelectOption[] = [
  { value: 'M', key: 'qualityTierMedium', fallback: 'Medium · lower GPU load' },
  { value: 'VL', key: 'qualityTierVeryLarge', fallback: 'Very Large · higher GPU load' },
  { value: 'UL', key: 'qualityTierUltraLarge', fallback: 'Ultra Large · highest GPU load' },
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

function isWindowsBrowser(): boolean {
  const platform = navigator.platform ?? '';
  return platform === '' || isWindowsPlatform(platform);
}

function backendOptions(): readonly SelectOption[] {
  return isWindowsBrowser()
    ? BACKEND_OPTIONS
    : BACKEND_OPTIONS.filter(option => option.value !== 'native');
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

export function syncQualitySegments(quality: HTMLSelectElement): void {
  const label = quality.closest('label');
  label?.querySelectorAll<HTMLButtonElement>('.quality-segment').forEach(button => {
    const active = button.dataset.value === quality.value;
    button.classList.toggle('active', active);
    button.setAttribute('aria-checked', String(active));
    button.tabIndex = active ? 0 : -1;
    button.disabled = quality.disabled;
  });
}

export function renderEnhancementSelects(
  root: HTMLElement,
  requestedMode: EnhancementMode = 'A',
  options: { includeRealEsrganCap?: boolean; qualityControl?: 'select' | 'segmented' } = {},
): EnhancementSelects {
  root.replaceChildren();

  const fields = document.createElement('div');
  fields.className = 'enhancement-fields-grid';
  root.append(fields);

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
  if (options.qualityControl === 'segmented') {
    qualityLabel.classList.add('quality-segment-field');
    const segments = document.createElement('div');
    segments.className = 'quality-segments';
    segments.setAttribute('role', 'radiogroup');
    segments.setAttribute('aria-label', message('quality', 'Quality'));
    const selectQuality = (value: string): void => {
      if (quality.disabled) return;
      if (quality.value === value) {
        syncQualitySegments(quality);
        return;
      }
      quality.value = value;
      syncQualitySegments(quality);
      quality.dispatchEvent(new Event('change', { bubbles: true }));
    };
    const segmentButtons = QUALITY_OPTIONS.map(optionData => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'quality-segment';
      button.dataset.value = optionData.value;
      button.setAttribute('role', 'radio');
      button.setAttribute('aria-checked', 'false');
      button.tabIndex = -1;
      button.textContent = (message(optionData.key, optionData.fallback).split('·')[0] ?? optionData.fallback).trim();
      button.addEventListener('click', () => selectQuality(optionData.value));
      segments.append(button);
      return button;
    });
    segments.addEventListener('keydown', event => {
      const values = QUALITY_OPTIONS.map(optionData => optionData.value);
      const index = Math.max(0, values.indexOf(quality.value));
      let nextIndex: number | null = null;
      if (event.key === 'ArrowRight' || event.key === 'ArrowDown') nextIndex = (index + 1) % values.length;
      else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') nextIndex = (index - 1 + values.length) % values.length;
      else if (event.key === 'Home') nextIndex = 0;
      else if (event.key === 'End') nextIndex = values.length - 1;
      if (nextIndex === null) return;
      const nextValue = values[nextIndex];
      const nextButton = segmentButtons[nextIndex];
      if (!nextValue || !nextButton) return;
      event.preventDefault();
      selectQuality(nextValue);
      nextButton.focus();
    });
    quality.classList.add('quality-select-hidden');
    quality.tabIndex = -1;
    quality.setAttribute('aria-hidden', 'true');
    qualityLabel.insertBefore(segments, quality);
    syncQualitySegments(quality);
  }
  const { label: backendLabel, select: backend } = createSelectField('backend', 'Backend', 'backend', backendOptions());
  const windowsBrowser = isWindowsBrowser();
  if (!windowsBrowser) backendLabel.style.display = 'none';

  const description = document.createElement('p');
  description.id = 'mode-description';
  description.className = 'mode-description';
  description.setAttribute('aria-live', 'polite');

  const rendererFields = document.createElement('div');
  rendererFields.className = 'enhancement-renderer-grid';
  rendererFields.append(backendLabel);

  fields.append(modeLabel, qualityLabel);
  root.append(description, rendererFields);
  const controls: EnhancementSelects = { mode, quality, backend, description };
  if (options.includeRealEsrganCap === false) {
    if (!windowsBrowser) rendererFields.style.display = 'none';
    return controls;
  }
  const { label: capLabel, select: realesrganCap } = createSelectField(
    'realesrganCap', 'Real-ESRGAN detail', 'realesrgan-cap', REALESRGAN_CAP_OPTIONS,
  );
  rendererFields.append(capLabel);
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
