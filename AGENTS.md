# AGENTS.md — AniWebScale (anime4kBrowser)

## Language rule

The entire codebase is English: code, comments, documentation, commit
messages, and log/error strings. The only exception is translation data:
the German locale files (`public/_locales/de/`,
`website/public/locales/de.json`) are product translations and stay
German. The English locale is the source; `npm run sync:locales` mirrors
extension keys into the website catalog.

## Commands

- Build: `npm run build:chrome` / `build:firefox` (regenerates presets first)
- Tests: `npx vitest run` (fast, no generation); `npm test` regenerates first
  (after a fresh clone, run `npm run generate:presets` once first)
- Typecheck: `npx tsc --noEmit`; bench: `npx tsc --noEmit -p tsconfig.bench.json`
- Lint: `npx eslint . --max-warnings 0`
- Fast paths: `npm run typecheck:fast` and `npm run test:fast` skip
  `generate:presets` and rely on the committed generated files, which
  `npm run check:presets` verifies.
- Generated-file parity: `npm run check:presets`
- TypeScript dual setup: the `tsc` CLI is native TypeScript 7 via the
  `@typescript/native` alias package, while `require('typescript')`
  (typescript-eslint and scripts) resolves the
  `@typescript/typescript6` alias with the classic API. The scripts/ts-loader workspace pairs
  ts-loader 10 with TypeScript 7. The editor SDK is
  pinned to the alias in `.vscode/settings.json` until the native package
  ships a usable language server.

## Architecture

- Domain model and terminology: [CONTEXT.md](CONTEXT.md) — read it before
  changing core logic (Enhancer lifecycle, Runner broker/guard, precision
  policy, site access, native sessions).
- Webpack entries: `src/content.ts`, `src/background.ts`,
  `src/page/fullscreen-bridge.ts`, `src/ui/{popup,options,onboarding,grant}/`.
- Core enhancement logic lives in `src/core/`; pure decision modules in
  `src/shared/`; settings/storage helpers in `src/utils/`.

## Generated files — never edit by hand

- `.generated/` (pruned vendor bundle + model shards)
- `src/shared/generated-*.ts` via `scripts/generate-*.mjs` and
  `scripts/prune-anime4k-webgpu.mjs`
- `models/realesrgan/realesrgan-wgsl-weights.bin` and
  `src/shared/generated-wgsl-sr.ts` via
  `scripts/export-realesrgan-wgsl.mjs` — edit the model's exported
  weights only through the generator; `npm run check:presets` verifies
  sync
- `preset-graph.json` via `scripts/generate-preset-graph.mjs`
- `website/public/*.html`, `website/public/de/` and
  `website/public/sitemap.xml` via `npm run build:pages` in `website/`

## Conventions

- No code comments. Code must be self-explanatory through naming and
  structure; documentation belongs in `CONTEXT.md` and `docs/`, not inline.
- TypeScript strict, `noUnusedLocals`/`noUnusedParameters` on; ESLint must
  stay at 0 warnings. Dead exports are removed, not kept "just in case".
- Tests: `tests/*.test.ts` (Vitest; jsdom subset listed in
  `vitest.config.mts`). Behavior tests assert observed outcomes, not
  implementation internals.
- Commits: English, `type: summary` style (e.g. `refactor: ...`,
  `perf: ...`, `chore: ...`).

## Working tree

The tree may contain in-progress user work. Check `git status` before
editing and never revert, stage, or commit unrelated changes unasked.
Before declaring work done, run typecheck, lint, tests, and
`check:presets` (plus a production build when bundling is affected).
