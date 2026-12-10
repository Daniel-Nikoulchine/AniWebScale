// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { renderEnhancementSelects } from '../src/ui/enhancement-controls';
import { refreshModeUi } from '../src/ui/mode-ui';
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

  it('groups modes by pass and renders the description with renderer controls below it', () => {
    const root = document.createElement('div');
    const controls = renderEnhancementSelects(root, 'AA_FAST');
    expect(Array.from(controls.mode.querySelectorAll('optgroup')).map(group => group.label)).toEqual([
      'Anime4K single pass',
      'Anime4K double pass, full quality',
      'Anime4K double pass, faster second pass',
      'AI upscaling | GPU intensive',
    ]);
    expect(controls.description.id).toBe('mode-description');
    expect(root.querySelector('.enhancement-fields-grid #backend')).toBeNull();
    expect(root.querySelector('.enhancement-renderer-grid #backend')).not.toBeNull();
  });

  it('renders quality as segments on large pages and keeps the select as state', () => {
    const root = document.createElement('div');
    const controls = renderEnhancementSelects(root, 'A', { qualityControl: 'segmented' });
    const buttons = Array.from(root.querySelectorAll<HTMLButtonElement>('.quality-segment'));
    expect(buttons.map(button => button.textContent)).toEqual(['Medium', 'Very Large', 'Ultra Large']);
    expect(controls.quality.classList.contains('quality-select-hidden')).toBe(true);
    expect(controls.quality.closest('label')?.classList.contains('quality-segment-field')).toBe(true);
    let changes = 0;
    controls.quality.addEventListener('change', () => { changes += 1; });
    buttons[2].click();
    expect(controls.quality.value).toBe('UL');
    expect(changes).toBe(1);
    expect(buttons[2].classList.contains('active')).toBe(true);
    expect(buttons[2].getAttribute('aria-checked')).toBe('true');

    controls.quality.value = 'VL';
    const frameGeneration = document.createElement('input');
    frameGeneration.type = 'checkbox';
    refreshModeUi({
      mode: controls.mode,
      quality: controls.quality,
      backend: controls.backend,
      frameGeneration,
      description: controls.description,
    });
    expect(buttons[1].classList.contains('active')).toBe(true);
    expect(buttons[1].tabIndex).toBe(0);
  });

  it('hides the backend selection off Windows and falls back to Auto', () => {
    vi.stubGlobal('navigator', { platform: 'Linux x86_64' });
    try {
      const root = document.createElement('div');
      const controls = renderEnhancementSelects(root);
      expect(Array.from(controls.backend.options).map(option => option.value)).toEqual(['auto', 'webgpu']);
      expect(controls.backend.closest('label')?.style.display).toBe('none');
      controls.backend.value = 'native';
      const frameGeneration = document.createElement('input');
      frameGeneration.type = 'checkbox';
      refreshModeUi({
        mode: controls.mode,
        quality: controls.quality,
        backend: controls.backend,
        frameGeneration,
        description: controls.description,
      });
      expect(controls.backend.value).toBe('auto');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps both forced backends on Windows', () => {
    vi.stubGlobal('navigator', { platform: 'Win32' });
    try {
      const root = document.createElement('div');
      const controls = renderEnhancementSelects(root);
      expect(Array.from(controls.backend.options).map(option => option.value)).toEqual(['auto', 'webgpu', 'native']);
      expect(controls.backend.closest('label')?.style.display).not.toBe('none');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('summarizes the effective quality tiers and warns about UL only at UL', () => {
    const root = document.createElement('div');
    const controls = renderEnhancementSelects(root, 'AA_FAST');
    const frameGeneration = document.createElement('input');
    frameGeneration.type = 'checkbox';
    const refresh = () => refreshModeUi({
      mode: controls.mode,
      quality: controls.quality,
      backend: controls.backend,
      frameGeneration,
      description: controls.description,
    });

    controls.quality.value = 'UL';
    refresh();
    expect(controls.description.textContent).toContain('Pass 1 UL, pass 2 VL.');
    expect(controls.description.textContent).toContain('Ultra Large needs a strong GPU. 24 FPS is not guaranteed.');

    controls.quality.value = 'M';
    refresh();
    expect(controls.description.textContent).toContain('Pass 1 M, pass 2 M.');
    expect(controls.description.textContent).not.toContain('24 FPS is not guaranteed');

    controls.mode.value = 'AA';
    controls.quality.value = 'VL';
    refresh();
    expect(controls.description.textContent).toContain('Both passes VL.');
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
