let catalog = {};

const STORAGE_KEY = 'aniwebscale-lang';

function resolveLanguage() {
  const requested = new URLSearchParams(window.location.search).get('lang');
  if (requested === 'de' || requested === 'en') {
    try { localStorage.setItem(STORAGE_KEY, requested); } catch { void 0; }
    return requested;
  }
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved === 'de' || saved === 'en') return saved;
  } catch { void 0; }
  const browser = navigator.languages?.[0] || navigator.language || 'en';
  return browser.toLowerCase().startsWith('de') ? 'de' : 'en';
}

export function t(key, fallback = '', replacements = {}) {
  const template = catalog[key]?.message || fallback;
  return Object.entries(replacements).reduce(
    (result, [name, replacement]) => result.replaceAll(`{${name}}`, String(replacement)),
    template,
  );
}

const ALLOWED_LOCALIZED_TAGS = new Set(['BR', 'EM', 'STRONG', 'B', 'I']);
const DROPPED_LOCALIZED_TAGS = new Set(['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'TEMPLATE']);

function sanitizeLocalizedHtml(html) {
  const template = document.createElement('template');
  template.innerHTML = html;
  const clean = node => {
    for (const child of [...node.childNodes]) {
      if (child.nodeType === Node.ELEMENT_NODE) {
        clean(child);
        if (DROPPED_LOCALIZED_TAGS.has(child.tagName)) {
          child.remove();
        } else if (!ALLOWED_LOCALIZED_TAGS.has(child.tagName)) {
          child.replaceWith(...[...child.childNodes]);
        } else {
          for (const attribute of [...child.attributes]) child.removeAttribute(attribute.name);
        }
      } else if (child.nodeType !== Node.TEXT_NODE) {
        child.remove();
      }
    }
  };
  clean(template.content);
  return template.content;
}

export function setLanguage(lang) {
  try { localStorage.setItem(STORAGE_KEY, lang); } catch { void 0; }
  window.location.reload();
}

export async function loadLocalization(root = document) {
  const language = resolveLanguage();
  const response = await fetch(`/locales/${language}.json`, { cache: 'no-cache' });
  if (!response.ok) throw new Error(`Localization catalog unavailable (${response.status}).`);
  catalog = await response.json();
  root.documentElement.lang = language;
  root.querySelectorAll('[data-i18n]').forEach(element => {
    const translated = t(element.dataset.i18n);
    if (translated) element.replaceChildren(sanitizeLocalizedHtml(translated));
  });
  root.querySelectorAll('[data-i18n-aria-label]').forEach(element => {
    const translated = t(element.dataset.i18nAriaLabel);
    if (translated) element.setAttribute('aria-label', translated);
  });
  root.querySelectorAll('[data-i18n-alt]').forEach(element => {
    const translated = t(element.dataset.i18nAlt);
    if (translated) element.setAttribute('alt', translated);
  });
  root.querySelectorAll('[data-lang-toggle]').forEach(button => {
    button.classList.toggle('active', button.dataset.langToggle === language);
    button.setAttribute('aria-pressed', String(button.dataset.langToggle === language));
  });
}
