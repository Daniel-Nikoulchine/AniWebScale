# Store review

## Fixed identities

- Chrome: `dlomjcbmgkfaebhplgoihbjfclaagike` (derived from the committed public manifest key).
- Firefox: `aniwebscale@korrespont.com`.
- Native host: `io.github.anime4k_browser.native`.

`npm run check:identities` verifies them before release.

## Permission justification

| Permission | Purpose |
|---|---|
| `storage` | Save presets, renderer choice, site consent locally. |
| `activeTab` | Coordinate enhancement with the tab the user invokes from the extension UI. |
| `scripting` | Register content scripts only after the user grants a site origin; remove them on revoke. |
| `webNavigation` | Enumerate the frames of a tab (player iframe origin checks, diagnostics). No navigation history is read. |
| `nativeMessaging` (optional) | Connect to the optional locally installed native renderer. Requested only from a user gesture when the user selects a native backend; never requested at install time. |
| `http://*/*`, `https://*/*` (optional host permissions) | Find and enhance video elements across streaming sites. |

Origins are optional host permissions: users grant one origin at a time from the popup. Store screenshots must explain that processing starts from the extension UI and runs locally.

## Data disclosure

- Firefox required categories: none. AniWebScale collects no personal data.
- Privacy policy URL: `https://aniwebscale.pages.dev/privacy`.

## Submission gate

- `npm run build:all` - reject `localhost` in output.
- `node scripts/check-release-manifest.mjs dist-chrome dist-firefox` - release manifest shape gate (no E2E `host_permissions`/`content_scripts` leak, Firefox declares no data-collection categories).
- `npm run check:bundle-sizes` - lazy chunk, wasm, and total size budgets.
- Run unit/type tests, inspect both manifests, scan bundles for secrets.
- Provide privacy URL, permission explanations, screenshots, support e-mail.