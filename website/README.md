AniWebScale is a fully free static marketing site for the AniWebScale browser extension. It has no backend, no API, no database, no account system and no payment integration.

## Pages

- `index.html` — Landing page with features, FAQ, download links
- `privacy.html`, `support.html`, `imprint.html`, `terms.html` — Legal and contact pages
- `404.html` — Custom error page

## Local setup

```bash
cd website
npm ci
npm start
```

Opens `http://localhost:4242` with the static site. Requires no configuration, environment variables or third-party services.

## Pages and translations

`public/*.html`, `public/de/*.html` and `public/sitemap.xml` are generated and
committed. Never edit them by hand. Their sources are:

- `templates/*.html` — one template per page, shared parts in `templates/partials/`
- `public/locales/{en,de}.json` — the texts, inserted through `{{text:key}}`
  and `{{attr:key}}`

```bash
npm run build:pages     # regenerate after changing a template or a text
npm run check:pages     # CI drift gate
npm run check:locales   # bidirectional en/de key parity
```

English lives at `/`, German at `/de/`. `public/entry.js` sends visitors who
arrive on an English page to the German one if they chose German earlier or
their browser is set to German. Links inside the site are never redirected.

## Deployment

Run `npm run build:pages` first, then upload `public/` as-is to any static host
(for Cloudflare Pages: `npx wrangler pages deploy` — the pinned wrangler
devDependency and `wrangler.toml` in this directory drive the deploy). The site
is committed to Cloudflare Pages but works with any static host.
