// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import de from '../public/_locales/de/messages.json';

const readPage = (name: string): string => readFileSync(`src/ui/${name}/${name}.html`, 'utf8')
  .replace(/<script[^>]*><\/script>/g, '')
  .replace(/<link[^>]*>/g, '');

const query = <T extends HTMLElement>(selector: string): T => {
  const element = document.querySelector<T>(selector);
  if (!element) throw new Error(`Missing ${selector}`);
  return element;
};

function stubBrowser(): void {
  const stored: Record<string, unknown> = { uiLanguage: 'en', mode: 'B', quality: 'VL' };
  const event = { addListener: vi.fn(), removeListener: vi.fn() };
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn() }));
  vi.stubGlobal('chrome', {
    i18n: { getUILanguage: () => 'en', getMessage: () => '' },
    runtime: {
      id: 'test',
      getManifest: () => ({ version: '1.0.0' }),
      getURL: (path: string) => path,
      sendMessage: async () => ({ ok: true, applied: true }),
    },
    tabs: { query: async () => [] },
    permissions: {
      contains: async () => false,
      getAll: async () => ({ origins: [] }),
      onAdded: event,
      onRemoved: event,
    },
    storage: {
      onChanged: event,
      local: {
        get: async () => ({ ...stored }),
        set: (values: object, callback?: () => void) => {
          Object.assign(stored, values);
          callback?.();
          return Promise.resolve();
        },
      },
    },
  });
}

const optionTexts = (selector: string): (string | null)[] =>
  [...query<HTMLSelectElement>(selector).options].map(option => option.textContent);

async function loadPage(name: 'options' | 'onboarding'): Promise<void> {
  vi.resetModules();
  stubBrowser();
  document.documentElement.innerHTML = readPage(name);
  const ready = vi.spyOn(document, 'addEventListener');
  if (name === 'options') await import('../src/ui/options/options');
  else await import('../src/ui/onboarding/onboarding');
  const start = ready.mock.calls.find(([type]) => type === 'DOMContentLoaded')?.[1] as () => void;
  start();
}

function switchToGerman(): void {
  const language = query<HTMLSelectElement>('#language');
  language.value = 'de';
  language.dispatchEvent(new Event('change'));
}

describe('switching the settings language', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('updates every dynamic text on the options page', async () => {
    await loadPage('options');
    await vi.waitFor(() => expect(query('#native-host-status').textContent).toBe('Unavailable'));
    expect(query('#mode-description').textContent).toMatch(/^Softer restoration/);

    switchToGerman();
    await vi.waitFor(() => expect(query('#webgpu-status').textContent).toBe(de.statusUnavailable.message));

    expect(query('#native-host-status').textContent).toBe(de.statusUnavailable.message);
    expect(query('#mode-description').textContent).toBe(de.modeBDescription.message);
    expect(query('#diagnostics-tab').textContent).toBe(de.diagnosticsNoTabs.message);
    expect([...document.querySelectorAll('button.quality-segment')].map(button => button.textContent))
      .toEqual(['Mittel', 'Sehr groß', 'Ultra groß']);
    expect(query('.quality-segments').getAttribute('aria-label')).toBe(de.quality.message);
    expect(optionTexts('#theme')).toEqual(['Automatisch', 'Hell', 'Dunkel']);
    expect(query('#permissions').textContent).toContain(de.nativePermissionDescription.message);
    expect(query('#enhancement').textContent).toContain(de.streamingBlackDescription.message);
    expect(query('#enhancement-controls').textContent).toContain(de.liveStatisticsHint.message);

    query<HTMLSelectElement>('#mode').dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(query('#status').textContent).toBe(de.settingsSaved.message));
  });

  it('updates the quality tiers, theme names and mode description during onboarding', async () => {
    await loadPage('onboarding');
    await vi.waitFor(() => expect(query('#mode-description').textContent).not.toBe(''));
    switchToGerman();
    await vi.waitFor(() => expect(optionTexts('#theme')).toEqual(['Automatisch', 'Hell', 'Dunkel']));
    expect([...document.querySelectorAll('[data-i18n-short]')].map(button => button.textContent))
      .toEqual(['Mittel', 'Sehr groß', 'Ultra groß']);
    expect(query('.quality-segment-field .quality-segments').getAttribute('aria-label')).toBe(de.quality.message);
  });
});
