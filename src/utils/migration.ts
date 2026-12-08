import type { Anime4KWebExtSettings } from '../types';
import { legacyTierToQuality } from '../shared/presets';
import { isRealEsrganCapHeight } from '../shared/realesrgan-auto-cap';
import { RENDER_SETTING_KEYS } from './settings-change';
import { normalizeSettings } from './settings';
import { readTheme } from './settings-change';

const CURRENT_CONFIG_VERSION = 13;


const LEGACY_SITE_PROFILE_KEY_PREFIX = 'aniwebscaleSiteProfileV1:';

const MIGRATION_KEYS = {
  sync: [...RENDER_SETTING_KEYS, 'selectedModeId', 'theme', '_configVersion'],
  local: [
    ...RENDER_SETTING_KEYS,
    'selectedModeId',
    'theme',
    '_configVersion',
    'performanceTier',
    'hasCompletedOnboarding',
    'siteAccessModelAcknowledged',
    'uiLanguage',
    'verboseLogging',
  ],
  syncRemoval: [
    ...RENDER_SETTING_KEYS,
    'selectedModeId',
    'theme',
    '_configVersion',
    'output',
    'targetResolutionSetting',
    'whitelistEnabled',
    'whitelist',
    'customModes',
    'enableCrossOriginFix',
    'enhancementModes',
    'realesrganPrecision',
  ],
  localRemoval: [
    'performanceTier',
    'gpuBenchmarkResult',
    '_benchmarkInProgress',
    'selectedModeId',
    'realesrganPrecision',
  ],
} as const;

export interface NormalizedLegacySettings extends Anime4KWebExtSettings {
  hasCompletedOnboarding: boolean;
  siteAccessModelAcknowledged: boolean;
}

async function needsMigration(): Promise<boolean> {
  const data = await chrome.storage.local.get(['_configVersion']);
  const stored = data._configVersion;
  return (typeof stored === 'number' ? stored : 0) < CURRENT_CONFIG_VERSION;
}

export function normalizeLegacySettings(
  syncData: Record<string, unknown>,
  localData: Record<string, unknown>,
): NormalizedLegacySettings {
  const base = normalizeSettings(syncData);
  const quality = syncData.quality !== undefined && base.quality === syncData.quality
    ? base.quality
    : localData.performanceTier
      ? legacyTierToQuality(localData.performanceTier)
      : base.quality;
  return {
    ...base,
    quality,
    realesrganCapHeight: isRealEsrganCapHeight(syncData.realesrganCapHeight)
      ? syncData.realesrganCapHeight
      : isRealEsrganCapHeight(localData.realesrganCapHeight)
        ? localData.realesrganCapHeight
        : base.realesrganCapHeight,
    hasCompletedOnboarding: typeof localData.hasCompletedOnboarding === 'boolean'
      ? localData.hasCompletedOnboarding
      : false,
    siteAccessModelAcknowledged: typeof localData.siteAccessModelAcknowledged === 'boolean'
      ? localData.siteAccessModelAcknowledged
      : false,
  };
}

async function migrateToCurrentConfig(): Promise<void> {
  const [syncData, localData] = await Promise.all([
    chrome.storage.sync.get([...MIGRATION_KEYS.sync]),
    chrome.storage.local.get([...MIGRATION_KEYS.local]),
  ]);
  const allLocal = await chrome.storage.local.get(null);
  const legacyProfileKeys = Object.keys(allLocal).filter(key => key.startsWith(LEGACY_SITE_PROFILE_KEY_PREFIX));

  const sourceData = { ...localData, ...syncData };
  const normalized = normalizeLegacySettings(sourceData, localData);
  const theme = readTheme(sourceData);

  await chrome.storage.local.set({
    extensionEnabled: normalized.extensionEnabled,
    mode: normalized.mode,
    quality: normalized.quality,
    backend: normalized.backend,
    statsEnabled: normalized.statsEnabled,
    autoFullscreenEnabled: normalized.autoFullscreenEnabled,
    frameGenerationEnabled: normalized.frameGenerationEnabled,
    realesrganCapHeight: normalized.realesrganCapHeight,
    theme,
    hasCompletedOnboarding: normalized.hasCompletedOnboarding,
    siteAccessModelAcknowledged: normalized.siteAccessModelAcknowledged,
    uiLanguage: sourceData.uiLanguage === 'en' || sourceData.uiLanguage === 'de'
      ? sourceData.uiLanguage
      : 'auto',
    verboseLogging: sourceData.verboseLogging === true,
    _configVersion: CURRENT_CONFIG_VERSION,
  });

  await Promise.all([
    chrome.storage.sync.remove([...MIGRATION_KEYS.syncRemoval]),
    chrome.storage.local.remove([...MIGRATION_KEYS.localRemoval, ...legacyProfileKeys]),
  ]);
}

export async function ensureLatestConfig(): Promise<void> {
  if (await needsMigration()) await migrateToCurrentConfig();
}
