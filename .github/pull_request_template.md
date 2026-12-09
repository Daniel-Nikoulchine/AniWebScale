## Summary

<!-- What changes and why. -->

## Verification

- [ ] `npm run check:presets`
- [ ] `npx tsc --noEmit` (plus `npm run typecheck:shared` for shared changes)
- [ ] `npx eslint . --max-warnings 0`
- [ ] `npx vitest run`
- [ ] Production build affected: `npm run build:chrome` / `build:firefox` and `npm run check:bundle-sizes`

## Notes

<!-- Generated files changed, manifest/permission changes, follow-ups. -->
