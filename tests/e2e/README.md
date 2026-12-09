# Browser end-to-end tests

The harness uses only local fixtures. Two loopback servers provide a same-origin
video, a CORS-enabled video origin, and a cross-origin iframe. The VP9 fixture is
embedded in `server.mjs`, so neither network access nor ffmpeg is needed at test
time.

## First run

```powershell
npm run test:e2e:install
npm run test:e2e
```

`test:e2e:install` stores Playwright Chromium and Firefox under the ignored
`.tmp/ms-playwright` directory. This is intentional: current branded Chrome
releases may reject the command-line flags used to side-load unpacked
extensions, while Playwright's Chromium build supports them. Playwright has no
Firefox extension loading API, so the Firefox spec passes
`--start-debugger-server=<port>` as a launch argument and installs
`dist-firefox` as a temporary add-on over the DevTools remote debugging
protocol, the same `installTemporaryAddon` request `web-ext` sends. The launch
sets `devtools.debugger.prompt-connection=false` so Firefox does not prompt
for remote debugging connections.

Run one browser only with:

```powershell
npm run test:e2e:chrome
npm run test:e2e:firefox
```

GPU presentation cases require `E2E_HEADED=1`. Headless Chromium runs skip
those cases. Set `ANIME4K_REQUIRE_E2E_CAPABILITIES=1` to fail instead of
skipping when a required capability is missing. CI sets both flags. Set `E2E_CHROMIUM_BINARY` or
`FIREFOX_BINARY` to use explicit browser executables. A missing Firefox is a
test failure so cross-browser acceptance cannot silently lose half its scope.
Firefox runs headless by default. Headless Firefox may expose `navigator.gpu`
without returning a GPU adapter, so the live WebGPU output check then reports
as skipped and the source-visibility fallback is checked instead. Set
`E2E_FIREFOX_HEADLESS=0` to run Firefox headed when a real GPU adapter is
needed. On Linux, run headed under `xvfb-run` or set `E2E_USE_XVFB=1` so the
sandbox wrapper provides a display. Set
`ANIME4K_REQUIRE_E2E_CAPABILITIES=1` to reject skipped GPU coverage.

## Coverage

| Case | Chromium | Firefox |
|---|---:|---:|
| Same-origin and CORS video injection/source preservation | automated | automated |
| Cross-origin iframe (`all_frames`) | automated | automated |
| Dynamic replacement and 20 cleanup cycles | automated | automated |
| Multiple videos and one active WebGPU renderer | automated | automated |
| DOM subtitles and website controls | automated | automated |
| Fullscreen overlay reparenting | automated when Fullscreen API is exposed | automated |
| Navigation and empty-page cleanup | automated | automated |
| Live WebGPU frame processing | automated in headed mode with a working adapter | automated with a working adapter; otherwise explicitly skipped |

The local suite deliberately does not pretend to validate Widevine/Crunchyroll,
Windows Graphics Capture, D3D11 output, monitor switching, audio/video sync over
ten minutes, or black-frame behavior. Those require the native package, a real
protected stream, and manual/hardware acceptance runs. Firefox installs the
extension as a temporary add-on over RDP from the Playwright worker fixture
and the spec reads the self-test results from the fixture page itself.
The localhost command bridge used by the Firefox self-test is compile-time
gated by `ANIME4K_E2E=1`; normal development and release builds do not contain
that bridge.
