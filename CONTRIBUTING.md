# Contributing

## Setup

Requires Node.js 24 or newer (`.nvmrc` pins 26 for
development; see also `engines` in `package.json`), Rust with the
`wasm32-unknown-unknown` target for the pixels.wasm build, and Python
3.12 for shader/preset generation.

```sh
npm ci
npm run generate:presets
```

## Commands

- Build: `npm run build:chrome` / `build:firefox` (regenerates presets first)
- Tests: `npx vitest run` (fast, no generation); `npm test` regenerates first
- Typecheck: `npx tsc --noEmit`; shared-only: `npm run typecheck:shared`
- Lint: `npx eslint . --max-warnings 0`
- Generated-file parity: `npm run check:presets`
- Clean build outputs: `npm run clean`

## Rules

The full rules live in [`AGENTS.md`](AGENTS.md) and the domain model in
[`CONTEXT.md`](CONTEXT.md). In short: all-English codebase, no code
comments (documentation belongs in `CONTEXT.md`/`docs/`), never edit
generated files by hand, dead exports are removed, commits use
`type: summary` style.
