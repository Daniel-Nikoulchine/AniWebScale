// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { ENHANCEMENT_MODES } from '../src/shared/presets';
import { MODE_PRESENTATIONS, renderModeDescription } from '../src/ui/mode-select';
import { setUiLanguage } from '../src/ui/i18n';
import de from '../public/_locales/de/messages.json';
import en from '../public/_locales/en/messages.json';

describe('enhancement mode descriptions', () => {
  afterEach(() => setUiLanguage('en'));

  it('gives every selectable mode a presentation', () => {
    expect(Object.keys(MODE_PRESENTATIONS)).toEqual(ENHANCEMENT_MODES);
  });

  it.each([['de', de], ['en', en]] as const)('renders every description from the %s catalog', async (language, catalog) => {
    await setUiLanguage(language);
    const messages = catalog as Record<string, { message: string }>;
    const element = document.createElement('p');
    for (const mode of ENHANCEMENT_MODES) {
      if (mode === 'REALESRGAN') continue;
      renderModeDescription(mode, element, 'UL');
      expect(element.textContent).toBe(messages[MODE_PRESENTATIONS[mode].descriptionKey]!.message);
    }
  });

  it('keeps the built-in fallbacks identical to the English catalog', () => {
    const messages = en as Record<string, { message: string }>;
    for (const presentation of Object.values(MODE_PRESENTATIONS)) {
      expect(presentation.description).toBe(messages[presentation.descriptionKey]!.message);
      expect(presentation.optionLabel).toBe(messages[presentation.optionKey]!.message);
    }
  });
});
