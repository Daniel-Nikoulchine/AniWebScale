import { loadLocalization, setLanguage, t } from './i18n.mjs';

loadLocalization().then(() => {
  window.aniwebscaleT = t;
  window.dispatchEvent(new CustomEvent('aniwebscale:localized'));
  document.querySelectorAll('[data-lang-toggle]').forEach(button => {
    button.addEventListener('click', () => setLanguage(button.dataset.langToggle));
  });
}).catch(error => {
  console.warn('[AniWebScale] Localization could not be loaded:', error);
});
