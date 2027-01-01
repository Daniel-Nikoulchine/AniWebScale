# Changelog

## Unreleased

### Changed

- The popup opens with one status line for the current site: access missing,
  ready, running, failed or turned off. It explains that enhancement starts in
  fullscreen and offers the matching action.
- Allowing a site activates every open tab of that site, even when the popup
  closes during the browser prompt. A badge marks tabs that need a reload, and
  the popup keeps a reload button visible after access is removed.
- Popup and onboarding show the GPU load of each profile and keep the advanced
  controls in a collapsible section.
- The comparison preview in onboarding and settings shows freely licensed
  footage from the Marya Morevna Demo, with credit.
- Anime4K offers six modes instead of nine. A+A, B+B and C+A now run the
  former Fast variants, and saved Fast selections are migrated.
- Frame generation removed end to end: the WebGPU and native renderer
  interpolation paths, the popup/options/onboarding toggle, the
  `frameGenerationEnabled` setting, and the native protocol field are gone.
  The native protocol version rises from 3 to 4, so an older native host is
  rejected until it is rebuilt. A stored `frameGenerationEnabled` value is
  ignored and no longer read.
- Bundle: ship only registry-listed RealESRGAN models (dynamic fp32 and
  int8-static) instead of the whole `models/` tree; fp16, static-shape,
  ncnn, and unregistered int8-dynamic assets no longer ship in the
  browser bundles.
- Native messaging is now an optional permission, requested from a user
  gesture when a native backend is selected instead of at install time.
- Background routes for settings updates, site-access sync, and native
  consent reset are restricted to extension pages; HTTP endpoint info is
  gated to granted content-script senders; iframe player-access requests
  must name an origin that is actually a frame of the sender's tab.
- The native Vulkan HTTP client sends its token in the
  `X-AniWebScale-Token` header; the Linux host accepts the header and
  restricts CORS to extension origins.
- Coverage now spans all of `src/**/*.ts` (excluding generated files)
  with enforced thresholds; CI runs the unit suite once with coverage
  plus the no-E2E-hooks pass, with job timeouts and E2E diagnostics
  upload on failure.

### Fixed

- A GPU memory or validation error in the first frame after a pipeline build
  now triggers the fallback or restores the original video instead of
  covering it with a black picture.
- WebGPU device recovery gives up after three attempts within a minute. After
  such a GPU failure, enhancement stays off until fullscreen ends or the
  settings change.
- Diagnostics report Real-ESRGAN inference in the browser as `webgpu` and no
  longer name the removed worker and WASM paths.
- Leaving fullscreen while an enhancement is still starting now cancels the
  start and restores the page layout at once.
- A paused video is redrawn after a lost WebGPU device is recovered and
  after its source resolution changes.
- RealESRGAN with the native Vulkan runner follows a changed player size
  instead of scaling the output of the previous size.
- Reading diagnostics no longer makes idle videos take part in scroll
  positioning.
- Firefox manifest declared `authenticationInfo` and
  `personallyIdentifyingInfo` data collection that never happens; it now
  declares `required: ["none"]` and pins `strict_min_version` 140.0
  (142.0 on Android).
- Stale `models/realcugan/*` web-accessible-resource entry removed;
  explicit extension-pages CSP declared.
- Release builds verify the manifest shape and bundle budgets via
  `scripts/check-release-manifest.mjs` and `check-bundle-sizes`.

- Tooling: `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes`
  enabled for `src/` (separate test tsconfig), ESLint type-checked
  rules enabled for `src/`, silent error swallows now log at debug
  level, native-session recovery extracted into
  `NativeSessionRecovery`, worker fallback warnings gated behind the
  verbose-logging setting, vendor pipeline exports typed as
  `PipelineConstructor`, dependabot groups split runtime vs tooling,
  website icon font subset to the three used glyphs, enhancer
  renderer creation split out of `initRenderer`, pipeline drain
  stages extracted (`acquireReadback`, unpack, crop, runner/session
  branches), inference worker migrated from JavaScript to a typed
  TypeScript webpack entry (test hooks tree-shaken out of production
  builds; tiling generator now copies blocks verbatim), renderer
  stats reporting extracted to `FrameStatsRecorder`, enhancer stats
  handling extracted to `EnhancerStatsConsumer`, pipeline setup
  extracted to `createRealEsrganPipelineSetup`, Firefox E2E moved to
  a Playwright Test spec (temporary add-on installed over the DevTools
  protocol), weekly self-hosted GPU workflow for the shader golden
  suite, ORT wasm-EP asyncify fallback removed from the bundle
  (36.5 MB total),
  dead exports removed, duplicated `errorMessage`/hostname/WGSL-quad
  helpers unified, `wgsl-rewrite.ts` split into `scan`/`conv-fusion`/
  `vendor-policy`, session-recovery helpers moved to `shared/`,
  debug logging folded into the logger, generated shader snapshots
  integrity-pinned, jsdom tests marked by docblock, lefthook
  pre-commit added, website hardened (CSP, pinned wrangler/serve,
  compressed assets, sanitized localized markup).

### Removed

- Redundant `clean-webpack-plugin` dependency (webpack `output.clean`
  covers it).
