# AniWebScale

AniWebScale applies Anime4K and other anime-focused upscalers to HTML video
in real time. It ships as a Chrome/Firefox Manifest V3 extension and has an
optional Windows x64 renderer for frames that WebGPU cannot import, plus an
optional Linux ncnn-Vulkan RealESRGAN host for Firefox-based browsers.

The extension never rewrites `video.src`, reloads a stream, changes CORS
headers, or re-encodes media. Audio and playback stay with the website.

## Presets

All nine official mode graphs can be combined with the `M`, `VL`, and `UL`
quality levels, for 27 selectable presets:

| Mode | Pipeline |
| --- | --- |
| A | Clamp → Restore → Upscale |
| B | Clamp → RestoreSoft → Upscale |
| C | Clamp → DenoiseUpscale |
| A+A | Clamp → Restore → Upscale → Restore → Upscale |
| B+B | Clamp → RestoreSoft → Upscale → RestoreSoft → Upscale |
| C+A | Clamp → DenoiseUpscale → Restore → Upscale |
| A+A · Fast | Clamp → Restore → Upscale → Restore → Upscale, with the second stage one tier lower |
| B+B · Fast | Clamp → RestoreSoft → Upscale → RestoreSoft → Upscale, with the second stage one tier lower |
| C+A · Fast | Clamp → DenoiseUpscale → Restore → Upscale, with the second stage one tier lower |

In the Fast variants, steps after the first upscale run one quality tier
lower. UL runs as VL, VL runs as M, and M stays M.

`Output: Auto` targets the physical player size, including display scaling.
Quality is never silently reduced when rendering is too slow.

## AI upscale and frame generation

The Mode selector also exposes dedicated neural upscalers:

| Mode | Model and output |
| --- | --- |
| Real-ESRGAN AnimeVideo-v3 x4 | AnimeVideo-v3 SRVGGNetCompact, 4x output, input height capped by the Real-ESRGAN detail setting |

Real-ESRGAN precision is selected automatically per device and execution
provider — there is no precision dropdown: the native Vulkan host uses its
fp16-storage model and the built-in WGSL engine runs in fp16 when the
device supports shader-f16 and in fp32 otherwise. The live overlay reports which variant
served the frames. The `Real-ESRGAN detail` setting caps the inference input
height (2160 / 1440 / 1080 / 720 / 480 / 432 / 405 / 360) and is auto-stepped down under sustained load.

Frame generation is an independent option. It retains two enhanced frames on
the GPU, estimates short-range motion, and inserts one motion-adaptive midpoint
for 2x presentation cadence. It adds one decoded-frame of visual latency and is
reset automatically after a source resize or renderer change.

Every upscale mode and frame generation can run through WebGPU or the native
Windows renderer. The native Windows renderer is selectable and usable on
Windows only. Off Windows, Auto stays on WebGPU and never falls back to the
Windows renderer. On Windows, Auto uses Native for protected capture or
unavailable WebGPU and falls back to Native when WebGPU presentation fails;
forcing WebGPU keeps those failures explicit instead of silently changing
backends.

## How it works

- AniWebScale stays idle during ordinary playback. It starts automatically only
  after the user enters a video player's Fullscreen API mode and stops when
  that fullscreen mode ends. There is no per-video AniWebScale button.
- On readable video, a WebGPU canvas follows `requestVideoFrameCallback`. DOM
  controls and subtitles remain owned by the website.
- The dedicated Real-ESRGAN mode runs the AnimeVideo-v3 network on either backend.
- All inference is local; no video frame is sent to a server.
- Anime4K quality tiers and each generated neural model are separate lazy chunks;
  choosing one mode does not parse or load every other model into the tab.
- On EME/DRM, a `SecurityError`, or explicit `Backend: Native`, the extension
  can ask once per site for permission to use the local Windows renderer.
- The tab remains in its existing browser window; no browser popup is created
  and no tab is moved.
- `Anime4K.NativeHost.exe` uses the browser Native Messaging protocol and a
  current-user-only named pipe. `Anime4K.Renderer.exe` uses Windows Graphics
  Capture and Direct3D 11. No shader, weight, compiler, or executable is
  downloaded at runtime.

The native path does not bypass DRM. Crunchyroll, Widevine, Windows, the
browser, or the graphics driver can still return black protected frames. In
that case the renderer reports that protected content cannot be captured,
instructs the user to disable browser hardware acceleration and restart the
browser, and then restores the original tab and page state.

## Local installation

Install Node.js 24 or newer (`.nvmrc` pins 26 for development; see also `engines` in `package.json`), then build both browsers:

```powershell
npm ci
npm run build:all
```

Chrome:

1. Open `chrome://extensions`.
2. Enable Developer mode.
3. Choose **Load unpacked** and select `dist-chrome`.

Firefox:

1. Open `about:debugging#/runtime/this-firefox`.
2. Choose **Load Temporary Add-on**.
3. Select `dist-firefox/manifest.json`.

The unpacked Chrome ID is fixed to
`dlomjcbmgkfaebhplgoihbjfclaagike`. The Firefox ID is
`aniwebscale@korrespont.com`. Both values are verified from
`native/extension-identities.json` before a release build.

## Optional Windows renderer

Requirements:

- Windows 10/11 x64
- Visual Studio 2022 C++ Build Tools
- Windows 10/11 SDK with `fxc.exe`
- CMake 3.25 or newer
- Python 3.10 or newer (build-time shader packaging only)

Build and test it with:

```powershell
.\native\scripts\build.ps1 -Configuration Release
```

Install for the current user (no administrator rights) by double-clicking:

```text
native\Install Anime4K Native.cmd
```

The one-click installer copies the complete renderer, models, and runtimes to
LocalAppData and registers Chrome and Firefox. For a build-and-install command
from the repository, use:

```powershell
npm run install:native
```

Restart the browser after installing. Remove it by double-clicking
`native\Uninstall Anime4K Native.cmd` or with:

```powershell
npm run uninstall:native
```

Browser extensions cannot bootstrap a Native Messaging executable themselves:
Windows requires an external application installer to create the per-user host
registration. The included one-click installer is therefore the automatic
installation boundary.

## Optional Linux native host (ncnn/Vulkan)

For Firefox-based browsers on Linux (Zen, Firefox), `native/linux-host` builds
an ncnn-Vulkan RealESRGAN host that the extension reaches over a
token-authenticated loopback HTTP transport. The network runs in fp16 storage
by default; `--no-fp16` selects a true fp32-storage path whose inference-scale
governor keeps the frame inside a ~15 fps budget, and `ANIWEBSCALE_INFER_DIV=2`
halves the inference resolution for weaker GPUs. Build and install it with:

```bash
cmake -S native/linux-host -B native/linux-host/build -G Ninja
cmake --build native/linux-host/build --target aniwebscale-ncnn-host -j
bash native/scripts/install-linux-host.sh
```

See [`native/linux-host/README.md`](native/linux-host/README.md) for the build
dependencies, flags, environment variables and verification commands.

## Tests and packages

```powershell
npm run check:presets
npm run lint
npm run typecheck
npm run typecheck:shared
npm run check:identities
npm test
npm run test:coverage
npm run build:all
npm run check:bundle-sizes
npm run test:e2e
npm run build:native
npm run package:local
```

Public store bundles are built without any backend. The extension is fully free
and needs no account, license server or database.

`npm run package:local` creates:

- `artifacts/chrome-unpacked/`
- `artifacts/aniwebscale-chrome-<version>.zip`
- `artifacts/aniwebscale-firefox-<version>.xpi`
- `artifacts/aniwebscale-native-windows-x64-<version>.zip`

Before the first browser E2E run, use `npm run test:e2e:install`; details are
in [`tests/e2e/README.md`](tests/e2e/README.md).

Automated protocol, settings, graph, and native unit tests are included. GPU
golden-image testing, the RX 6750 XT performance target, and ten-minute
Crunchyroll smoke tests require the target hardware, installed browsers, and a
Crunchyroll account; they are not implied by a successful source build.
The reproducible checklist is in [`docs/TESTING.md`](docs/TESTING.md).

## Security and privacy

- No telemetry.
- No administrator installation.
- Website access is optional and granted per origin from the popup; the
  production manifest does not request blanket access at installation time.
- The native host accepts a fixed command schema and fixed extension IDs. It
  accepts no arbitrary HWND, filesystem path, URL, program, or command line.
- Native site permissions can be revoked in the extension settings.
- Session cleanup is shared across stop, navigation, tab close, renderer loss,
  and browser restart recovery.

## License

This project is MIT licensed. It derives from the MIT-licensed Anime4K,
Anime4K-WebGPU, and Anime4K-WebExtension projects. See
[`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) for attribution. Magpie is
not used or bundled.
