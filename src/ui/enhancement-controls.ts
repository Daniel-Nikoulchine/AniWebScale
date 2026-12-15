import type { EnhancementMode, QualityTier } from '../types';
import { isWindowsPlatform } from '../shared/backend-selection';
import { populateModeSelect } from './mode-select';
import { message } from './i18n';

export type EnhancementProfile = 'balanced' | 'strong' | 'ai';

export interface MixedViewControls {
  profileButtons: HTMLButtonElement[];
  isAdvanced: () => boolean;
}

interface EnhancementSelects {
  mode: HTMLSelectElement;
  quality: HTMLSelectElement;
  backend: HTMLSelectElement;
  description: HTMLParagraphElement;
  realesrganCap?: HTMLSelectElement;
  mixedView?: MixedViewControls;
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
  { value: '2160', key: 'realesrganCap2160', fallback: '2160p · 4K · Maximum detail' },
  { value: '1440', key: 'realesrganCap1440', fallback: '1440p · Very high detail' },
  { value: '1080', key: 'realesrganCap1080', fallback: '1080p · High detail' },
  { value: '720', key: 'realesrganCap720', fallback: '720p · Balanced detail' },
  { value: '480', key: 'realesrganCap480', fallback: '480p · Standard detail' },
  { value: '432', key: 'realesrganCap432', fallback: '432p · Lower detail' },
  { value: '405', key: 'realesrganCap405', fallback: '405p · Faster' },
  { value: '360', key: 'realesrganCap360', fallback: '360p · Lowest load' },
];

const ENHANCEMENT_PROFILES: Record<EnhancementProfile, { mode: EnhancementMode; quality?: QualityTier }> = {
  balanced: { mode: 'A', quality: 'M' },
  strong: { mode: 'AA', quality: 'VL' },
  ai: { mode: 'REALESRGAN' },
};

export function profileForSettings(mode: EnhancementMode, quality: QualityTier): EnhancementProfile | null {
  if (mode === 'REALESRGAN') return 'ai';
  if (mode === 'A' && quality === 'M') return 'balanced';
  if (mode === 'AA' && quality === 'VL') return 'strong';
  return null;
}

export function syncProfileSegments(
  buttons: readonly HTMLButtonElement[],
  mode: EnhancementMode,
  quality: QualityTier,
): void {
  const activeProfile = profileForSettings(mode, quality);
  buttons.forEach(button => {
    const active = button.dataset.profile === activeProfile;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
  });
}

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
  options: { includeRealEsrganCap?: boolean; qualityControl?: 'select' | 'segmented'; mixedView?: boolean } = {},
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

  let mixedView: MixedViewControls | undefined;
  if (!options.mixedView) {
    fields.append(modeLabel, qualityLabel);
  } else {
    const viewField = document.createElement('label');
    viewField.className = 'mixed-view-field';
    const viewTitle = document.createElement('span');
    viewTitle.dataset.i18n = 'enhancementView';
    viewTitle.textContent = message('enhancementView', 'View');
    const viewSegments = document.createElement('div');
    viewSegments.className = 'quality-segments mixed-view-segments';
    viewSegments.setAttribute('role', 'radiogroup');
    viewSegments.setAttribute('aria-label', message('enhancementView', 'View'));
    const viewButtons = ([
      { view: 'simple', key: 'enhancementViewSimple', fallback: 'Simple' },
      { view: 'advanced', key: 'enhancementViewAdvanced', fallback: 'Advanced' },
    ] as const).map(spec => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'quality-segment';
      button.dataset.view = spec.view;
      button.dataset.i18n = spec.key;
      button.textContent = message(spec.key, spec.fallback);
      button.setAttribute('aria-pressed', String(spec.view === 'simple'));
      button.classList.toggle('active', spec.view === 'simple');
      button.addEventListener('click', () => setMixedView(spec.view));
      return button;
    });
    viewSegments.append(...viewButtons);
    viewField.append(viewTitle, viewSegments);

    const simpleView = document.createElement('div');
    simpleView.className = 'mixed-simple-view';
    const simpleField = document.createElement('label');
    const simpleTitle = document.createElement('span');
    simpleTitle.dataset.i18n = 'imageEnhancement';
    simpleTitle.textContent = message('imageEnhancement', 'Image enhancement');
    const profileSegments = document.createElement('div');
    profileSegments.className = 'quality-segments mixed-profiles';
    profileSegments.setAttribute('role', 'radiogroup');
    profileSegments.setAttribute('aria-label', message('imageEnhancement', 'Image enhancement'));
    const profileButtons = ([
      { profile: 'balanced', key: 'profileBalanced', fallback: 'Balanced' },
      { profile: 'strong', key: 'profileStrong', fallback: 'Strong' },
      { profile: 'ai', key: 'profileAiMax', fallback: 'AI Max' },
    ] as const).map(spec => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'quality-segment mixed-profile-button';
      button.dataset.profile = spec.profile;
      button.dataset.i18n = spec.key;
      button.textContent = message(spec.key, spec.fallback);
      button.setAttribute('aria-pressed', 'false');
      button.addEventListener('click', () => selectProfile(spec.profile));
      return button;
    });
    profileSegments.append(...profileButtons);
    simpleField.append(simpleTitle, profileSegments);
    const openAdvanced = document.createElement('button');
    openAdvanced.type = 'button';
    openAdvanced.className = 'mixed-open-advanced';
    openAdvanced.dataset.i18n = 'openAdvancedSelection';
    openAdvanced.textContent = message('openAdvancedSelection', 'Advanced selection: Mode and quality');
    openAdvanced.addEventListener('click', () => setMixedView('advanced'));
    simpleView.append(simpleField, openAdvanced);

    const advancedView = document.createElement('div');
    advancedView.className = 'mixed-advanced-view mixed-hidden';
    const backButton = document.createElement('button');
    backButton.type = 'button';
    backButton.className = 'mixed-back-button';
    backButton.dataset.i18n = 'backToSimpleSelection';
    backButton.textContent = message('backToSimpleSelection', '← Back to simple selection');
    backButton.addEventListener('click', () => setMixedView('simple'));
    const advancedTitle = document.createElement('p');
    advancedTitle.className = 'mixed-subhead';
    advancedTitle.dataset.i18n = 'advancedModeQuality';
    advancedTitle.textContent = message('advancedModeQuality', 'Mode and quality');
    advancedView.append(backButton, advancedTitle, modeLabel, qualityLabel);

    function setMixedView(view: 'simple' | 'advanced'): void {
      const advanced = view === 'advanced';
      simpleView.classList.toggle('mixed-hidden', advanced);
      advancedView.classList.toggle('mixed-hidden', !advanced);
      viewButtons.forEach(button => {
        const active = button.dataset.view === view;
        button.classList.toggle('active', active);
        button.setAttribute('aria-pressed', String(active));
      });
      root.dispatchEvent(new CustomEvent('mixedviewchange', { bubbles: true }));
    }

    function selectProfile(profile: EnhancementProfile): void {
      const target = ENHANCEMENT_PROFILES[profile];
      const changedMode = mode.value !== target.mode;
      const changedQuality = target.quality !== undefined && quality.value !== target.quality;
      if (!changedMode && !changedQuality) {
        syncProfileSegments(profileButtons, mode.value as EnhancementMode, quality.value as QualityTier);
        return;
      }
      mode.value = target.mode;
      if (target.quality) {
        quality.value = target.quality;
        syncQualitySegments(quality);
      }
      syncProfileSegments(profileButtons, mode.value as EnhancementMode, quality.value as QualityTier);
      mode.dispatchEvent(new Event('change', { bubbles: true }));
      if (changedQuality) quality.dispatchEvent(new Event('change', { bubbles: true }));
    }

    syncProfileSegments(profileButtons, mode.value as EnhancementMode, quality.value as QualityTier);
    mixedView = {
      profileButtons,
      isAdvanced: () => !advancedView.classList.contains('mixed-hidden'),
    };
    fields.append(viewField, simpleView, advancedView);
  }
  root.append(description, rendererFields);
  const controls: EnhancementSelects = { mode, quality, backend, description, ...(mixedView ? { mixedView } : {}) };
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
