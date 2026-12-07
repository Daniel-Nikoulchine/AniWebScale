import { describe, expect, it } from 'vitest';
import { renderEnhancementSelects, syncQuickProfile } from '../src/ui/enhancement-controls';
import { collectRenderSettings } from '../src/ui/settings-controller';

describe('quick enhancement profiles', () => {
  it('applies the soft profile while preserving backend and independent toggles', () => {
    const controls = renderEnhancementSelects(document.createElement('div'));
    controls.backend.value = 'webgpu';
    controls.profile.value = 'soft';
    controls.profile.dispatchEvent(new Event('change'));
    const settings = collectRenderSettings({ ...controls, statistics: Object.assign(document.createElement('input'), { checked: true }), frameGeneration: Object.assign(document.createElement('input'), { checked: true }) });
    expect(settings).toMatchObject({ mode: 'B', quality: 'M', backend: 'webgpu', statsEnabled: true, frameGenerationEnabled: true });
  });

  it('keeps a custom setting and opens advanced controls without replacing it', () => {
    const controls = renderEnhancementSelects(document.createElement('div'), 'REALESRGAN');
    controls.quality.value = 'UL';
    syncQuickProfile(controls);
    expect(controls.profile.value).toBe('custom');
    expect(controls.mode.value).toBe('REALESRGAN');
    expect(controls.quality.value).toBe('UL');
    expect(controls.advanced.open).toBe(true);
  });

  it('starts with the simple default and shows advanced settings on request', () => {
    const controls = renderEnhancementSelects(document.createElement('div'));
    expect(controls.profile.value).toBe('standard');
    expect(controls.advanced.open).toBe(false);
    controls.profile.value = 'custom';
    controls.profile.dispatchEvent(new Event('change'));
    expect(controls.advanced.open).toBe(true);
    expect(controls.mode.value).toBe('A');
  });

  it('preserves advanced quality when selecting another quick profile', () => {
    const controls = renderEnhancementSelects(document.createElement('div'));
    controls.quality.value = 'UL';
    controls.profile.value = 'denoise';
    controls.profile.dispatchEvent(new Event('change'));
    expect(controls.mode.value).toBe('C');
    expect(controls.quality.value).toBe('UL');
    expect(controls.profile.value).toBe('custom');
    expect(controls.advanced.open).toBe(true);
  });
});
