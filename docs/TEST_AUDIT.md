# Test Audit from 20 October 2026

Historical snapshot: test counts and file references below describe that date.
For the current commands, coverage setup, and CI gates, see
[`TESTING.md`](TESTING.md).

The suite contains sensible behavior, protocol, and pixel checks. The audit
also found sham tests, incomplete success checks, and a real
fullscreen defect. The locations listed below have been corrected.

## Scope

All 103 existing Vitest files were reviewed based on their test bodies and assertions.
Notable cases were compared against the application code being invoked. In addition,
the Chromium specification, Firefox test scripts, native tests, Python tests,
shader golden checks, and benchmarks were reviewed for their test goals and failure outcomes.
This is not a complete mutation analysis of all individual tests.

Negative tests remain meaningful when they prevent a concrete disallowed action
and the suite also covers the allowed case. Call counts are relevant for resources,
queues, and concurrent initializations. Pure call counts,
however, do not prove a successful session start or correct renderer selection.
Comparisons between C++ and TypeScript, and between generated files, remain
retained because they compare separate consumers of the same contract.

## Corrected Findings

| Location | Finding | Change |
|---|---|---|
| `aniworld-webgpu.test.ts` | Compared only the geometry of the self-created mock with the self-set window. | Calls the real fullscreen detection and tests large as well as small videos. |
| `pixels-wasm.test.ts` | Four tests returned without an assertion when the WASM file was missing and were counted as passed. | A missing artifact reports four skipped tests. The memory growth test compares complete pixel buffers. |
| `renderer-idle-wait.test.ts` | The wait and timeout tests also accepted immediate resolution. | Checks with controlled time that the Promise initially remains pending and is resolved only after release or deadline expiry, respectively. |
| `realesrgan-runner-broker.test.ts` | Several fallback tests accepted any arbitrary object. The runner mock did not fulfill the result contract. | Checks the selected instance, restart, and a valid RGBA result. All client factories are controlled in the test. |
| `native-session.test.ts` | The supposed successful start actually ended with `unavailable`. Only connection calls were checked. | The mock responds with the requested session ID. Checks `started`, active stored session, and host start message. The separately tested capability check is isolated here. |
| `native-bridge.test.ts` | The handshake test did not prove enforcement of negotiated capabilities. | After the real message handshake, checks permitted configuration as well as rejection of mode, quality, and frame generation. Disconnecting discards the capabilities. |
| `runtime-messages.test.ts` | Several round trips used the builder result simultaneously as the expectation and could overlook valid but incorrect payloads. | Additional independent expectations check message types and concrete payloads. |
| `render-stats.test.ts` | The binding check merely repeated the number `3`. | Compares the TypeScript binding with the actual WGSL declaration. |
| `realesrgan-error-codes.test.ts` | Two tests merely repeated constant lists. | Now check the actual reaction of the runner guard to permanent and transient errors. |
| `realesrgan-browser-setup.test.ts` | One test merely required a defined factory object. | Creates a session without browser globals and checks model path, thread count, and concrete shape binding. |
| `firefox-store-lint-gate.test.ts` | A redundant existence test claimed executability but only checked `stat`. The CLI check did not require a success message. | Existence test removed; the real CLI run must report `RESULT: PASS` and end successfully. |
| `realesrgan-stillframe.test.ts` | Several named byte offsets were not checked at all. A determinism check used the same object twice. | Each parameterized offset has an assertion. Determinism is also checked with an independent buffer copy. |
| `backend-selection.test.ts` | A supposed combination of modes and backends repeated the same backend inputs. | Checks the activation rule separately and without ineffective backend repetitions. |
| `render-stats-tap.test.ts`, `video-population.test.ts` | Partially checked only list length or non-crashing. | Check the concretely received data or the received mapping, respectively. |
| `realesrgan-e2e-knobs.test.ts`, `webpack-chunk-pins.test.ts` | Redundant constant/import checks without additional behavior. | Removed; round trips and comparisons between consumers remain. |
| `fullscreen-layout-manager-enter.test.ts` | Null input checked only non-crashing; the global layout owner persisted between tests. | Checks subsequent successful entry and resets the owner after each test. The new file `fullscreen-layout-manager-document.test.ts` covers HTML/body fullscreen. |
| Firefox self-test | Missing WebGPU output was reported as a passed test, although only visibility of the original video was checked. | Explicitly reports the output as `SKIP` and checks the fallback separately. Strict mode rejects skipped capabilities. |
| `native/tests/protocol_fuzz_tests.cpp` | The NUL-byte case was converted as a C string into an empty string and merely repeated the empty input. | The fixture now explicitly contains a NUL byte. The full Windows fuzzer was not run here. |
| Chromium E2E and CI | Strict CI required graphics capability but started Chrome without the `E2E_HEADED=1` required by the tests. A cycle test did not use this prerequisite. | CI sets both flags; the cycle test uses the same prerequisite. Production branches additionally run with `npm run test:prod` in CI. |
| `fullscreen-layout-manager.ts` | The unchanged browser test found that HTML fullscreen used the entire page instead of the compact player as the layout root. | HTML and body again use the player selection. A separate player fullscreen container is retained so that adjacent controls remain visible. |

## Limitations

The renderer and enhancer tests frequently use `Object.create(...prototype)`
and replace internal methods. They check flow and state transitions, but do not prove
shader execution or real browser event ordering. Browser E2E and pixel/shader golden checks remain
required for that.

`webpack-chunk-pins.test.ts`, `native-workflow-runner.test.ts`, and parts of the
generator checks depend on source text patterns. They protect concrete package and
tooling contracts, but may trip on an equivalent reformatting.
A successful package build and the browser runs provide the additional check
against the shipped files.

The geometry fuzz tests use fixed seeds. Pixel tests compare in part
independent scalar references and in part two production paths with each other.
Such parity checks detect differences between paths, but not an error
that occurs identically in both paths. Concrete byte fixtures and the external
Anime4K reference therefore remain important.

Windows D3D11, named-pipe, DRM, and full shader golden checks were
not run in this Linux session. Benchmarks measure speed and
do not replace correctness checking. The full Firefox extension test must be distinguished
from the separately run Firefox fetch/native-client test.

## Verification

| Check | Result |
|---|---|
| `npm test` | 840 tests in 104 files passed. |
| `npm run test:prod` | 840 tests in 104 files passed. |
| Chromium E2E with `E2E_HEADED=1` and `ANIME4K_REQUIRE_E2E_CAPABILITIES=1` | All 26 tests passed, including graphics presentation, fullscreen, and 20 start/stop cycles. Run under Linux with Xvfb. |
| Firefox extension self-test under Xvfb | Passed with an explicitly skipped WebGPU output. This Firefox runner lacks an adapter; visibility of the original video is checked. |
| Firefox fetch and native client | Real browser runs with complete echo or complete RGBA result, respectively, passed. Corrupted results led to a non-zero exit code in both scripts. |
| `python -m unittest discover -s native/tools/tests` | All 17 tests passed. |
| Linux HTTP CTest | One test passed. |
| `npm run lint`, `tsc --noEmit` | Passed. |
| Production builds and bundle limits | Chrome and Firefox built; both size budgets met. |
| Strict Firefox mode without adapter | Ended with an error as expected, instead of accepting skipped graphics output as complete coverage. |
| Targeted mutation tests | Data loss in the title, incorrect native renderer selection, immediate continuation, shader binding drift, and disabled fullscreen detection each triggered assertion failures. All mutations were reverted. |
| Missing WASM file | Four tests explicitly reported as skipped. The artifact was restored afterwards. |

The two new DOM cases failed before the fullscreen correction and passed
afterwards. The existing Chromium test remained unchanged in content and also passes
with the correction.
