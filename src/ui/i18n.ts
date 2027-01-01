import enCatalogJson from '../../public/_locales/en/messages.json';
import deCatalogJson from '../../public/_locales/de/messages.json';
import { isUiLanguage, type UiLanguage } from '../utils/settings-change';


export type { UiLanguage };

interface CatalogEntry {
  message: string;
}

type Catalog = Record<string, CatalogEntry>;

const CATALOGS: Record<'en' | 'de', Catalog> = {
  en: enCatalogJson,
  de: deCatalogJson,
};

const STORAGE_KEY = 'uiLanguage';

let uiLanguage: UiLanguage = 'auto';
let resolvedLanguage: 'en' | 'de' = browserUiLanguage();

function browserUiLanguage(): 'en' | 'de' {
  const raw = typeof chrome !== 'undefined' && chrome.i18n?.getUILanguage
    ? chrome.i18n.getUILanguage()
    : 'en';
  return raw.split('-', 1)[0] === 'de' ? 'de' : 'en';
}

function applyLanguage(value: unknown): void {
  uiLanguage = isUiLanguage(value) ? value : 'auto';
  resolvedLanguage = uiLanguage === 'auto' ? browserUiLanguage() : uiLanguage;
}

export function getUiLanguage(): UiLanguage {
  return uiLanguage;
}

export async function initI18n(): Promise<void> {
  if (typeof chrome === 'undefined' || !chrome.storage?.local) return;
  try {
    const result = await chrome.storage.local.get([STORAGE_KEY]);
    applyLanguage(result[STORAGE_KEY]);
  } catch { void 0; }
}

export async function setUiLanguage(language: UiLanguage): Promise<void> {
  applyLanguage(language);
  if (typeof chrome === 'undefined' || !chrome.storage?.local) return;
  try {
    await chrome.storage.local.set({ [STORAGE_KEY]: language });
  } catch { void 0; }
}

export function message(
  key: string,
  fallback = '',
  replacements: Record<string, string | number> = {},
): string {
  const value = CATALOGS[resolvedLanguage]?.[key]?.message
    || (typeof chrome !== 'undefined' && chrome.i18n?.getMessage ? chrome.i18n.getMessage(key) : '');
  return Object.entries(replacements).reduce(
    (result, [name, replacement]) => result.replaceAll(`{${name}}`, String(replacement)),
    value || fallback,
  );
}

export function shortLabel(label: string): string {
  return (label.split('·')[0] ?? label).trim();
}

type LocalizedApplier = (element: HTMLElement, value: string) => void;

const LOCALIZED_ATTRIBUTES: ReadonlyArray<{ attribute: string; apply: LocalizedApplier }> = [
  {
    attribute: 'data-i18n',
    apply: (element, value) => {
      if (element instanceof HTMLOptGroupElement) element.label = value;
      else element.textContent = value;
    },
  },
  { attribute: 'data-i18n-short', apply: (element, value) => { element.textContent = shortLabel(value); } },
  { attribute: 'data-i18n-title', apply: (element, value) => element.setAttribute('title', value) },
  { attribute: 'data-i18n-placeholder', apply: (element, value) => element.setAttribute('placeholder', value) },
  { attribute: 'data-i18n-aria-label', apply: (element, value) => element.setAttribute('aria-label', value) },
];

export function localizeDocument(root: ParentNode = document): void {
  if (root instanceof Document) root.documentElement.lang = resolvedLanguage;
  for (const { attribute, apply } of LOCALIZED_ATTRIBUTES) {
    root.querySelectorAll<HTMLElement>(`[${attribute}]`).forEach(element => {
      const key = element.getAttribute(attribute) || '';
      const translated = message(key);
      if (translated) apply(element, translated);
    });
  }
}

