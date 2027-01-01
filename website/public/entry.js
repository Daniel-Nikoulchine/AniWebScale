(() => {
  const root = document.documentElement;
  const read = key => {
    try { return localStorage.getItem(key); } catch { return null; }
  };

  const savedTheme = read('aniwebscale-theme');
  const systemTheme = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  root.dataset.theme = savedTheme === 'light' || savedTheme === 'dark' ? savedTheme : systemTheme;

  const supported = language => (language === 'de' || language === 'en' ? language : null);
  const requested = supported(new URLSearchParams(window.location.search).get('lang'));
  const isInternalVisit = document.referrer.startsWith(`${window.location.origin}/`);
  const browserLanguage = navigator.language.toLowerCase().startsWith('de') ? 'de' : 'en';
  const preferred = root.lang === 'en' && !isInternalVisit
    ? supported(read('aniwebscale-lang')) ?? browserLanguage
    : root.lang;
  const language = requested ?? preferred;
  const alternate = document.querySelector(`link[rel="alternate"][hreflang="${language}"]`);
  if (language !== root.lang && alternate) {
    window.location.replace(new URL(alternate.href).pathname + window.location.hash);
  }
})();
