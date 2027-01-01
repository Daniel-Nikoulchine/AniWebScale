import type { EnhancementMode, QualityTier } from '../types';
import { isWindowsPlatform } from '../shared/backend-selection';
import { populateModeSelect } from './mode-select';
import { message, shortLabel } from './i18n';

type EnhancementProfile = 'balanced' | 'strong' | 'ai';

export interface MixedViewControls {
  profileButtons: HTMLButtonElement[];
  isAdvanced: () => boolean;
}

interface EnhancementSelects {
  mode: HTMLSelectElement;
  quality: HTMLSelectElement;
  backend: HTMLSelectElement;
  description: HTMLParagraphElement;
  statistics: HTMLInputElement | undefined;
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

interface ProfileOption {
  profile: EnhancementProfile;
  key: string;
  fallback: string;
  gpuLoad: 1 | 2 | 3;
  loadKey: string;
  loadFallback: string;
}

const PROFILE_OPTIONS: readonly ProfileOption[] = [
  { profile: 'balanced', key: 'profileBalanced', fallback: 'Balanced', gpuLoad: 1, loadKey: 'gpuLoadLow', loadFallback: 'Low GPU load' },
  { profile: 'strong', key: 'profileStrong', fallback: 'Strong', gpuLoad: 2, loadKey: 'gpuLoadHigh', loadFallback: 'High GPU load' },
  { profile: 'ai', key: 'profileAiMax', fallback: 'AI Max', gpuLoad: 3, loadKey: 'gpuLoadVeryHigh', loadFallback: 'Very high GPU load' },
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

function createGpuLoadMeter(spec: ProfileOption): HTMLElement {
  const meter = document.createElement('span');
  meter.className = 'gpu-load';
  meter.dataset.load = String(spec.gpuLoad);
  meter.setAttribute('role', 'img');
  meter.dataset.i18nAriaLabel = spec.loadKey;
  meter.dataset.i18nTitle = spec.loadKey;
  const label = message(spec.loadKey, spec.loadFallback);
  meter.setAttribute('aria-label', label);
  meter.title = label;
  meter.append(...Array.from({ length: 3 }, () => document.createElement('i')));
  return meter;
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
  options: { includeRealEsrganCap?: boolean; qualityControl?: 'select' | 'segmented'; mixedView?: boolean; includeStatistics?: boolean } = {},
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
    segments.dataset.i18nAriaLabel = 'quality';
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
      button.dataset.i18nShort = optionData.key;
      button.textContent = shortLabel(message(optionData.key, optionData.fallback));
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

  const statisticsToggleHost = document.createElement('div');
  statisticsToggleHost.className = 'mixed-statistics-toggle';
  const statistics = options.includeStatistics
    ? renderToggle(statisticsToggleHost, {
        id: 'statistics',
        titleKey: 'liveStatistics',
        titleFallback: 'Live statistics',
        descriptionKey: 'liveStatisticsHint',
        descriptionFallback: 'FPS, timing and dropped frames',
        compact: true,
      })
    : undefined;

  let mixedView: MixedViewControls | undefined;
  if (!options.mixedView) {
    if (statisticsToggleHost.childElementCount > 0) fields.append(modeLabel, qualityLabel, statisticsToggleHost);
    else fields.append(modeLabel, qualityLabel);
  } else {
    const profileField = document.createElement('div');
    profileField.className = 'mixed-profile-field';
    const profileTitle = document.createElement('span');
    profileTitle.className = 'mixed-profile-title';
    profileTitle.dataset.i18n = 'imageEnhancement';
    profileTitle.textContent = message('imageEnhancement', 'Image enhancement');
    const profileSegments = document.createElement('div');
    profileSegments.className = 'quality-segments mixed-profiles';
    profileSegments.setAttribute('role', 'group');
    profileSegments.dataset.i18nAriaLabel = 'imageEnhancement';
    profileSegments.setAttribute('aria-label', message('imageEnhancement', 'Image enhancement'));
    const profileButtons = PROFILE_OPTIONS.map(spec => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'quality-segment mixed-profile-button';
      button.dataset.profile = spec.profile;
      button.setAttribute('aria-pressed', 'false');
      const name = document.createElement('span');
      name.dataset.i18n = spec.key;
      name.textContent = message(spec.key, spec.fallback);
      button.append(name, createGpuLoadMeter(spec));
      button.addEventListener('click', () => selectProfile(spec.profile));
      return button;
    });
    profileSegments.append(...profileButtons);
    profileField.append(profileTitle, profileSegments);

    const advanced = document.createElement('details');
    advanced.className = 'mixed-advanced';
    const advancedSummary = document.createElement('summary');
    advancedSummary.dataset.i18n = 'enhancementViewAdvanced';
    advancedSummary.textContent = message('enhancementViewAdvanced', 'Advanced');
    advanced.append(advancedSummary, modeLabel, qualityLabel, rendererFields);
    if (statisticsToggleHost.childElementCount > 0) advanced.append(statisticsToggleHost);
    advanced.addEventListener('toggle', () => {
      root.dispatchEvent(new CustomEvent('mixedviewchange', { bubbles: true }));
    });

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
      isAdvanced: () => advanced.open,
    };
    fields.append(profileField, description, advanced);
  }
  if (!options.mixedView) root.append(description, rendererFields);
  const controls: EnhancementSelects = { mode, quality, backend, description, statistics, ...(mixedView ? { mixedView } : {}) };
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


