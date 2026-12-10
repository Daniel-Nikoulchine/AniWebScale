# CONTEXT — Domain Model

Terms that have a fixed meaning in the code. New modules are named after
these concepts; changes to meanings are maintained here.

## Extension Core

**Enhancer** — the per-`<video>` instance (`VideoEnhancer`) that starts
enhancement, stops it, applies settings, and switches between backends.
Exactly one enhancer is active at a time (`activeEnhancer` arbitration).

**Enhancer Lifecycle** — the ordered sequence of start, stop, backend switch,
settings change, and fullscreen reconcile for an enhancer. It must not commit a
stale transition decision after a newer change.

**Video Population** — the managed set of all video instances on a page.
It covers discovery, assignment, replacement-video reattach, and deinitialization;
the population itself does not decide which video wins fullscreen.

**Site Access** — the user permission for which origins the extension
runs on at all (optional host permissions + dynamic content-script
registration). The **Site Access Service** module in `src/site-access.ts`
owns the operations `grant / revoke / describe / synchronize`; UI pages
and background listeners are only callers.

**Fullscreen Context** — the question "which video is currently fullscreen and
wins the enhancement selection". Owned by the fullscreen-context module
(`src/core/fullscreen-context.ts`): subscription (incl. `window.top`),
authoritative fullscreen element, **Preferred Video** (choice by area,
then videoId), change event. Overlay, layout manager, and enhancer
consume the decision; they do not derive it themselves from the DOM.

**Transition** — every state change to an enhancer's backend
(start, stop, backend switch, apply settings, fullscreen
reconcile). Transitions run through **one** serialized chain per
enhancer; revision checks are an internal safeguard, not a caller contract.

**Native Session Client** — the module that encapsulates the message protocol to the
background page for native sessions (claim, fallback request,
stop, update, playback state, release). The enhancer calls only this
client; in tests, a fake is the second adapter at the seam.

**Applying Settings (applySettings)** — save (render +
local keys), notify the background, report the result in three stages:
`applied | saved-not-applied | failed`. All UI pages use the same
function; no page composes it itself anymore.

## Protocol

**Runtime Request** — message from Content/UI to the background
(`chrome.runtime.sendMessage`), strictly parsed and built via constructors
(`src/shared/runtime-messages.ts`).

**Frame Message** — message from the background to a content-script frame
(`chrome.tabs.sendMessage`), the same discipline in both directions.

## RealESRGAN

**Pipeline** — the GPU pipeline class (`createRealEsrganPipelineClass` in
`src/core/realesrgan-pipeline.ts`), which serializes per frame readback, path selection,
inference dispatch, and composition via staging slots. The GPU composer's
tile upload writes tile buffers in place at their byte offsets (one
`writeBuffer` for the contiguous batched case, one per tile otherwise)
instead of concatenating a fresh copy first.

**Runner** — an inference backend behind `RealEsrganInferenceRunner`
(own WGSL SR engine or native Vulkan host via
`runFrame`/`runFrameRgba`). Runners are selected via the **Runner Broker**
(`src/core/realesrgan-runner-broker.ts`): native-first with
retry cooldown, then the WGSL SR runner, E2E override to force the WGSL runner. The interface carries its
capabilities (target downscale, `maxInFlight`, RGBA fast path) as
declared optional members — no duck typing. Longevity: runners
are process-lifetime singletons of the broker; a runner-guard death verdict
escalates via `markRunnerDead` to the broker (health owner), which
discards the cache and re-selects on the next resolve. Policy and
statistics vocabulary says **Runner**.

**WGSL SR Runner** — the own WGSL inference engine
(`src/core/realesrgan-wgpu-engine.ts`, adapter in
`realesrgan-wgpu-runner.ts`): the exported AnimeVideo x4 graph (18 convs,
17 PReLUs, DepthToSpace, nearest resize, add, clip) as tap-major f16 WGSL
conv kernels with fused PReLU, ping-pong feature buffers, and a fused
final stage. Weights come from `realesrgan-wgsl-weights.bin`, exported by
`scripts/export-realesrgan-wgsl.mjs` from the fp32 ONNX (metadata in
`src/shared/generated-wgsl-sr.ts`); the file is verified by
`check:presets`. Measured on an RX 6750 XT at 853x480: 41.7 ms end to end
against 155.8 ms for the ORT fp32 session and 104 ms for ORT fp16 with
GPU-buffer outputs, PSNR about 48 dB against the ORT fp32 output. One
non-obvious kernel cost: addressing weights through a uniform-carried
base offset inside the inner loop measured 4x slower than a zero base
with per-layer weight buffers, so each layer owns a weight buffer and
the kernel reads weights from offset zero.

**Runner Guard** — the failover policy (`src/core/realesrgan-runner-guard.ts`):
transient timeouts get a budget, permanent errors and
budget consumption disable the runner for this pipeline. Classifies via error codes on
rejections, never via message text. Transient is what is in
`REALESRGAN_TRANSIENT_ERROR_CODES` (`worker-timeout`,
`native-frame-failed`, `native-frame-timeout`).

**Model Selection** — the asset module (`src/core/realesrgan-model-assets.ts`),
which owns the class model URL resolution (the dynamic model URL per
class from the registry in `realesrgan-models.ts`). A
**Runner Binding** couples runner + model selection — the pipeline passes
the resolved URL per frame and the runner interface itself stays
model-agnostic (the native host has its model baked in, the WGSL engine
runs its exported weights).

**Frame Decision** — the pure per-frame decision core
(`src/shared/realesrgan-frame-decision.ts`): letterbox sequence (verify →
reset → poll → observe → snap — the order carries the correctness),
target geometry (`planCropGeometry`), and stillframe hold gate. The trackers
stay with the pipeline owner; the drain consumes decisions and
does only GPU work.

**Inference Path** — the pure decision
(`src/shared/realesrgan-inference-path.ts`), in which form a frame enters
inference (`tight-rgba | planar`) and which runner serves it
(`runner-rgba | runner-planar`). The drain consumes the tag
and receives narrowed buffers back.

**Pixels Wasm (Main Thread)** — the content-thread instance of
`wasm/pixels.wasm` (`src/shared/pixels-wasm.ts`), started fire-and-forget
by the pipeline loader. Its only main-thread consumer is
the CPU compose: `composeTileResults` runs `compose_planar_exec` for
uniform tiles when the module is ready; there is no JS fallback — when
the module is unavailable the frame is dropped by pipeline-output. The
single-tile shortcut is unchanged (returns the tile rgb directly, no
module needed). A wasm trap disables the module. Input/readback/pack
conversions stay in JS: measured end-to-end (incl. staging copies) they
are tie-or-slower than the JS loops, while compose is 2-4x faster in wasm.
The wasm pack steps (weighted normalize, RGBA byte pack) run as explicit
f32x4 SIMD loops in the crate, about 3-5x faster than the previous scalar
loops on the same data. The single-tile pack (`compose_single_exec`)
computes in f32 where it used to compute in f64, so individual bytes can
differ by 1 LSB from the JS f64 pack on values whose scaled result lands
exactly on a rounding boundary (about 0.02% of bytes on random data).

**Precision (Auto)** — the compute precision chosen per device at
runner creation; no user setting (`realesrganPrecision` removed). Native
Vulkan host → fp16 storage (own model). Own WGSL SR engine → fp16
compute when the device advertises shader-f16, f32 compute otherwise
(exported weights, see **WGSL SR Runner**). The reported variant is
carried by `RealEsrganPhaseStats.precision` (overlay + E2E stats).

**Frame Job** — the job orchestration (`src/core/realesrgan-frame-job.ts`)
over the pacing scheduler. It owns the presentation watermark
`claimPresentation`, which monotonically tracks what is actually **presented**
(for out-of-band presentation in the drain: an older late-arriving frame must
never cosmetically paint over a newer result, but an older yet newest completed one
is still shown), as well as delegation to the scheduler. Slot bookkeeping and
adapter backpressure stay with their owners (pipeline staging, client).

**Tiling** — the tile planning (`src/shared/realesrgan-tile-geometry.ts`):
the geometry tool owns the planning API (`adaptiveRealEsrganTiling`,
`planRealEsrganTiles`, `planUniformTiles`) and the feather window, one
formula for all compose engines.

**Auto-Cap** — the load control (`src/shared/realesrgan-auto-cap.ts`):
sustained overload steps the live inference height down the ladder
(and back up when there is headroom), without changing saved
settings.

**Letterbox** — the content detection (`src/shared/realesrgan-letterbox.ts`):
hysteretically adopted content rectangle, verified per frame against the bars;
only the content goes into inference.

**Stillframe** — the holding (`src/shared/realesrgan-stillframe.ts`):
when the exact runner input repeats, inference and compose are
skipped and the presented result is held.

**Error Codes** — the taxonomy (`src/shared/realesrgan-error-codes.ts`):
`[RealESRGAN:{code}]` before plain text in logs, codes on rejections for
policy decisions. Fatal (no recovery: gate falls) vs. transient
(retry covers it: gate counts); `auto-cap-step` is informative (belongs in
neither set). Producers tag, the guard decides —
producer-side classification by code, never by prose (the native
client tags itself).

**Fp32 Governor** — the load controller of the Linux ncnn host in fp32 storage mode
(`--no-fp16`/`ANIWEBSCALE_NO_FP16=1`, elemsize 4 across the whole chain). Real
fp32 is ~2.5x slower than fp16; the governor therefore lowers per frame the
inference scaling (fractional CPU box downsample of the input) to a
network-time budget and lets the fp32 postproc upscale via bilinear to the
presentation target. On by default (44ms budget), disableable via
`ANIWEBSCALE_FP32_BUDGET_MS=0`; fp16 storage and the tiled path remain
untouched.

## Renderer

**Renderer** — the WebGPU part (device, pipelines, presentation). Owns
its GPU device behind an injectable provider (test seam). The
pipeline contract is two-phase: `pass(encoder)` encodes,
`afterSubmit()` is called after `queue.submit()` — pipelines with
post-submit work (RealESRGAN readback) register their
completion tracking only there; the ordering is an interface contract, not a
timing accident.

**Frame Generation** — interpolation subsystem of the renderer behind the
`FrameGenerationHost` seam; owns the two-texture history.

**Native Session** — the Windows-side renderer session, managed by the
background (`NativeSession` machine) via the native messaging host.

**Anime4K accumulation precision** — fused multi-kernel conv groups and
their fused depth expansion accumulate in f16 (`mat4x4<f16>`,
`vec4<f16>` accumulators, f32 texture loads and stores) when the device
advertises `shader-f16`, and in f32 otherwise. The renderer requests
the feature when the adapter offers it. Single-kernel conv shaders
stay in f32: their loads dominate and f16 accumulation does not pay
off there (the M tiers stay bit-identical to the f32 build). Measured
on RX 6750 XT (720p source, GPU timestamps): VL 3.07→1.82 ms, UL
6.93→3.34 ms, M 1.27→1.25 ms. Pixel difference against the f32 build
on the golden fixture: RMSE ≈ 0.0004, p99 ≈ 0.0016 (VL/UL); M exact.

## Anime4K fast presets

**Fast presets (AA_FAST, BB_FAST, CA_FAST)** use the same step lists as
AA, BB and CA. Steps up to and including the first Upscale or
DenoiseUpscale step run at the selected quality tier. All later steps
run one tier lower: UL runs as VL, VL runs as M, and M stays M because
the repository has no S tier. At M the tier rule changes nothing.
ClampHighlights does not depend on the tier.

Fast modes insert AutoDownscalePre directly after the first Upscale or
DenoiseUpscale step when a Restore or RestoreSoft step follows. The
scheduler runs that step only when the current width and height both
exceed the target width and height. It then resizes the texture to the
target size and passes that size as params. The scheduler skips the
step in all other cases. The base modes A, B, C, AA, BB and CA do not
contain AutoDownscalePre and stay unchanged. The native Windows fast
presets contain only the tier rule and do not contain the
AutoDownscalePre step.
