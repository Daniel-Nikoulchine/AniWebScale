// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { renderEnhancementSelects } from '../src/ui/enhancement-controls';
import { collectRenderSettings } from '../src/ui/settings-controller';

describe('enhancement selects', () => {
  it('renders mode, quality and backend without a profile selector', () => {
    const root = document.createElement('div');
    const controls = renderEnhancementSelects(root);
    expect(root.querySelector('#quick-profile')).toBeNull();
    expect(controls.mode.value).toBe('A');
    expect(controls.quality.value).toBe('M');
    expect(controls.backend.value).toBe('auto');
  });

  it('shows the controls directly without an accordion and keeps the requested mode', () => {
    const root = document.createElement('div');
    const controls = renderEnhancementSelects(root, 'REALESRGAN');
    expect(root.querySelector('details')).toBeNull();
    expect(controls.mode.value).toBe('REALESRGAN');
  });

  it('collects render settings from the selects and toggles', () => {
    const controls = renderEnhancementSelects(document.createElement('div'));
    controls.mode.value = 'B';
    controls.backend.value = 'webgpu';
    const settings = collectRenderSettings({ ...controls, statistics: Object.assign(document.createElement('input'), { checked: true }), frameGeneration: Object.assign(document.createElement('input'), { checked: true }) });
    expect(settings).toMatchObject({ mode: 'B', quality: 'M', backend: 'webgpu', statsEnabled: true, frameGenerationEnabled: true });
  });
});
