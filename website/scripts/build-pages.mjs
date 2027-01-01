#!/usr/bin/env node
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';

const ORIGIN = 'https://aniwebscale.pages.dev';
const LANGUAGES = {
  en: { base: '', ogLocale: 'en_US' },
  de: { base: '/de', ogLocale: 'de_DE' },
};
const SITEMAP_PRIORITIES = { index: '1.0', support: '0.7', privacy: '0.4', terms: '0.4', imprint: '0.3' };

const templatesUrl = new URL('../templates/', import.meta.url);
const publicUrl = new URL('../public/', import.meta.url);
const check = process.argv.includes('--check');

const readText = url => readFile(url, 'utf8');
const pagePath = (name, language) => {
  const { base } = LANGUAGES[language];
  return name === 'index' || name === '404' ? `${base}/` : `${base}/${name}`;
};
const escapeAmpersands = text => text.replace(/&(?!#?\w+;)/g, '&amp;');
const escapeAttribute = text => escapeAmpersands(text).replaceAll('"', '&quot;').replaceAll('<', '&lt;');

function expandIncludes(source, partials) {
  return source.replace(/^( *)\{\{include:([\w-]+)\}\}$/gm, (_match, indent, name) => {
    if (!(name in partials)) throw new Error(`Unknown partial: ${name}`);
    return expandIncludes(partials[name].trimEnd(), partials)
      .split('\n').map(line => indent + line).join('\n');
  });
}

function renderPage(name, source, language, catalog) {
  const other = Object.keys(LANGUAGES).find(candidate => candidate !== language);
  const translate = key => {
    const message = catalog[key]?.message;
    if (!message) throw new Error(`${name} (${language}): missing translation ${key}`);
    return message;
  };
  const values = {
    lang: language,
    base: LANGUAGES[language].base,
    home: pagePath('index', language),
    origin: ORIGIN,
    canonical: ORIGIN + pagePath(name, language),
    ogLocale: LANGUAGES[language].ogLocale,
    ogLocaleAlternate: LANGUAGES[other].ogLocale,
  };
  const resolvers = {
    text: key => escapeAmpersands(translate(key)),
    attr: key => escapeAttribute(translate(key)),
    url: target => pagePath(name, target),
    current: target => (target === language ? ' aria-current="true"' : ''),
  };
  return source.replace(/\{\{(?:(\w+):)?(\w+)\}\}/g, (match, kind, key) => {
    if (kind in resolvers) return resolvers[kind](key);
    if (!kind && key in values) return values[key];
    throw new Error(`${name}: unknown placeholder ${match}`);
  });
}

function renderSitemap() {
  const entries = Object.entries(SITEMAP_PRIORITIES).flatMap(([name, priority]) =>
    Object.keys(LANGUAGES).map(language => [
      '  <url>',
      `    <loc>${ORIGIN}${pagePath(name, language)}</loc>`,
      ...Object.keys(LANGUAGES).map(alternate =>
        `    <xhtml:link rel="alternate" hreflang="${alternate}" href="${ORIGIN}${pagePath(name, alternate)}"/>`),
      `    <priority>${priority}</priority>`,
      '  </url>',
    ].join('\n')));
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"',
    '        xmlns:xhtml="http://www.w3.org/1999/xhtml">',
    ...entries,
    '</urlset>',
    '',
  ].join('\n');
}

async function readHtmlDirectory(directoryUrl) {
  const files = (await readdir(directoryUrl)).filter(file => file.endsWith('.html')).sort();
  return Object.fromEntries(await Promise.all(files.map(async file =>
    [file.slice(0, -'.html'.length), await readText(new URL(file, directoryUrl))])));
}

const partials = await readHtmlDirectory(new URL('partials/', templatesUrl));
const pages = await readHtmlDirectory(templatesUrl);
const outputs = new Map([['sitemap.xml', renderSitemap()]]);
for (const language of Object.keys(LANGUAGES)) {
  const catalog = JSON.parse(await readText(new URL(`locales/${language}.json`, publicUrl)));
  const directory = LANGUAGES[language].base.slice(1);
  for (const [name, source] of Object.entries(pages)) {
    const path = directory ? `${directory}/${name}.html` : `${name}.html`;
    outputs.set(path, renderPage(name, expandIncludes(source, partials), language, catalog));
  }
}

const stale = [];
for (const [path, content] of outputs) {
  const url = new URL(path, publicUrl);
  if (check) {
    if (await readText(url).catch(() => null) !== content) stale.push(path);
  } else {
    await mkdir(new URL('.', url), { recursive: true });
    await writeFile(url, content);
  }
}
if (stale.length > 0) {
  console.error(`Generated website pages are out of date: ${stale.join(', ')}. Run npm run build:pages.`);
  process.exit(1);
}
console.log(check ? `${outputs.size} generated website files are current.` : `Generated ${outputs.size} website files.`);
