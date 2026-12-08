import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  containsRenderSettingChange,
  shouldApplySettingsChange,
  subscribeRenderSettings,
  RENDER_SETTING_KEYS,
} from '../src/utils/settings-change';
import { normalizeSettingChange, normalizeSettings } from '../src/utils/settings';

describe('settings normalization', () => {
  it('normalizeSettings reads schema fields and the legacy selected mode', () => {
    expect(normalizeSettings({ mode: 'B', quality: 'UL', selectedModeId: 'x' }).mode).toBe('B');
    expect(normalizeSettings({ selectedModeId: 'builtin-mode-b' }).mode).toBe('B');
    expect(normalizeSettings({ quality: 'NOPE', extensionEnabled: 'yes' })).toMatchObject({
      quality: 'M',
      extensionEnabled: true,
    });
  });

  it('normalizeSettingChange defaults removals and rejects invalid present values', () => {
    expect(normalizeSettingChange('mode', undefined)).toBe('A');
    expect(normalizeSettingChange('statsEnabled', undefined)).toBe(false);
    expect(normalizeSettingChange('mode', 'NOPE')).toBeUndefined();
    expect(normalizeSettingChange('mode', null)).toBeUndefined();
    expect(normalizeSettingChange('realesrganCapHeight', 432)).toBe(432);
    expect(normalizeSettingChange('verboseLogging', undefined)).toBe(false);
    expect(normalizeSettingChange('verboseLogging', 'yes')).toBeUndefined();
  });
});

describe('settings storage change routing', () => {
  it.each([...RENDER_SETTING_KEYS])('applies relevant local key %s', key => {
    expect(shouldApplySettingsChange({ [key]: { oldValue: null, newValue: true } }, 'local')).toBe(true);
    expect(RENDER_SETTING_KEYS.has(key)).toBe(true);
  });

  it.each([
    'aniwebscaleActiveEnhancementV1',
    'anime4kNativeSessionV3',
    'anime4kNativeConsentByOrigin',
    'theme',
    '_configVersion',
    'verboseLogging',
    'selectedModeId',
  ])('ignores internal local key %s', key => {
    expect(shouldApplySettingsChange({ [key]: { oldValue: null, newValue: true } }, 'local')).toBe(false);
  });

  it('ignores historical sync events even for a preference key', () => {
    expect(shouldApplySettingsChange({ extensionEnabled: { newValue: false } }, 'sync')).toBe(false);
  });

  it('containsRenderSettingChange detects at least one render key', () => {
    expect(containsRenderSettingChange({ mode: { newValue: 'B' } })).toBe(true);
    expect(containsRenderSettingChange({ theme: { newValue: 'dark' } })).toBe(false);
    expect(containsRenderSettingChange({})).toBe(false);
  });

  it('autoFullscreenEnabled is a render key (drift regression)', () => {
    expect(shouldApplySettingsChange({ autoFullscreenEnabled: { oldValue: true, newValue: false } }, 'local')).toBe(true);
  });
});

describe('subscribeRenderSettings', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('delivers only local render-relevant changes and unsubscribes', () => {
    type Listener = (changes: Record<string, unknown>, area: string) => void;
    const listeners = new Set<Listener>();
    vi.stubGlobal('chrome', {
      storage: {
        onChanged: {
          addListener: (listener: Listener) => { listeners.add(listener); },
          removeListener: (listener: Listener) => { listeners.delete(listener); },
        },
      },
    });
    const received: Array<Record<string, unknown>> = [];
    const unsubscribe = subscribeRenderSettings(settings => received.push(settings));
    const fire = (changes: Record<string, unknown>, area: string): void => {
      for (const listener of [...listeners]) listener(changes, area);
    };

    fire({ mode: { newValue: 'B' } }, 'local');
    fire({ theme: { newValue: 'dark' } }, 'local');
    fire({ mode: { newValue: 'B' } }, 'sync');
    fire({ 'aniwebscaleSiteProfileV1:https://anime.example': { newValue: {} } }, 'local');
    expect(received).toEqual([{ mode: 'B' }]);

    fire({ mode: { oldValue: 'B' } }, 'local');
    expect(received).toEqual([{ mode: 'B' }, { mode: 'A' }]);

    fire({ mode: { newValue: 'NOPE' } }, 'local');
    expect(received).toEqual([{ mode: 'B' }, { mode: 'A' }, {}]);

    unsubscribe();
    fire({ mode: { newValue: 'C' } }, 'local');
    expect(received).toHaveLength(3);
    expect(listeners.size).toBe(0);
  });
});
