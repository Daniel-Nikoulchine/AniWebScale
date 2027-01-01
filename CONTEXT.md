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
reconcile). Settings, fullscreen reconciles, auto-cap steps, and target
refreshes are queued and run one after the other per enhancer. Stops, renderer
failures, protected playback, and ended native sessions supersede: they run
immediately, and the work they overtake must check its revision after every
wait and may not commit anything once it is stale. Queued work may supersede
from inside itself; it must never enqueue and wait, which would deadlock.

**Active Backend** — what currently renders a video: nothing, a WebGPU renderer,
or a native session with its id. It is independent of whether a transition is
pending, so a transition always knows what it has to release. Events from any
native session other than the active one are ignored.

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
`src/core/realesrgan-pipeline.ts`). It admits frames, claims staging slots,
primes the output and hands each submitted frame to its **Frame Strategy**.

**Pipeline Session** — the state shared by a pipeline and its strategy
(`src/core/realesrgan-pipeline-session.ts`): the active runner behind the
Runner Guard, the Frame Job, phase statistics, error escalation and the
first-result and destroyed flags.

**Frame Strategy** — how a frame reaches the runner, chosen once per
pipeline (`src/core/realesrgan-frame-strategy.ts`). The texture strategy
scans on the GPU and lets the WGSL runner write the output texture. The
readback strategy copies pixels to the CPU, crops them, calls the native
or WGSL runner and uploads the result. Each readback frame holds its
buffers in one lease, which returns them to the pool on every exit.

**Runner** — an inference backend behind `RealEsrganInferenceRunner`
(own WGSL SR engine or native Vulkan host via
`runFrame`/`runFrameRgba`). Runners are selected via the **Runner Broker**
(`src/core/realesrgan-runner-broker.ts`): native-first with
retry cooldown, then the WGSL SR runner, E2E override to force the WGSL runner. The interface carries its
capabilities (target downscale, `maxInFlight`, RGBA fast path) as
declared optional members — no duck typing. The broker caches the native runner across renderer changes and binds
the WGSL runner to the current renderer device. Device replacement creates
a new WGSL runner. A runner-guard death verdict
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

Each feature plane stores four channels per pixel in a vector. Every
3×3 tap reads its 4×4 weight matrix directly from the exported layout.
Bias and PReLU offsets in the GPU uniforms count vectors. The metadata
counts scalars. The last layer produces 12 vectors per input position.
Each vector holds a row of four subpixels for one color channel. The
final shader combines three such vectors with the input RGB and writes
four output pixels per invocation.

On RDNA 2 with shader-f16 and Float16Array, the engine prepares
Winograd F(2,3) weights for the sixteen 64-to-64 layers and the
64-to-48 output convolution. The latter uses six groups of eight
channels, adds bias without applying PReLU and always checks tile
edges. If its shader fails to compile, the last convolution falls back
to the direct path independently of the hidden layers. One thread
produces a 2×2 tile of eight channels. The shader multiplies the 16
transformed taps one column at a time. This groups the four vertical
transforms that read the same horizontal intermediates. Tap indices
remain in row-major order in the weight buffer and accumulators.
Each matrix-vector product accumulates columns 3 through 0 with
explicit vector FMAs. This order matched the previous matrix operator
on the RDNA 2 video benchmark.
Each feature plane includes a
zero border of one pixel on each side. Odd dimensions add another zero
column on the right or row at the bottom so the last tile can read all
16 values unconditionally. WebGPU initializes these buffers to zero.
Both direct and transformed layers write only the interior, preserving
the border across partial updates. The RGB input stays tightly packed.
The edge shader suppresses stores beyond the final pixel. If the padded
plane exceeds 1,048,576 positions, the engine uses direct convolution
with unpadded planes to keep each FP16 feature buffer within 128 MiB.
For a single change rectangle covering
at least 75% of the crop, the engine recomputes the entire crop with
Winograd when the crop covers at least
12,000 input pixels. This keeps all layer inputs current across the
full image, including the context outside the change rectangle.
A single smaller rectangle with at least 65,536 changed bounding-box
positions and both sides at least 128 pixels also uses Winograd.
Each layer rounds the dispatch origin down to the even tile grid of
the crop. This preserves the same FP16 arithmetic as a full dispatch.
The first direct layer has radius one. Rounding can couple both outputs
on each axis of a transformed tile, so each of the next 17 layers has
conservative radius two. The final texture update extends 35 pixels
past the change. Earlier layers expand by another two pixels per step
back to a 69-pixel margin at the first convolution. Extra workgroup
lanes can write scratch features outside that margin. Only the valid
interior reaches the persistent output.
The transformed weights occupy 2 MiB plus 96 KiB for the output per engine. Initialization failure,
smaller patches, multi-region updates, pans and buffer
inference use direct convolution.
FP16 rounding can change the final RGB bytes. A partial update can
therefore combine previously transformed results with direct results.

Each direct convolution invocation handles two positions and shares the weight
matrix between them. For neighbors, the second input vector becomes
the first on the next horizontal tap. This requires four input reads
per row instead of six. Pairs straddling a pan gap read both sides
independently. Odd widths skip the second store on the final pair.
The third dispatch dimension indexes the region and a slice of the
output channels. Large regions use two channel slices. Full images use
16×4 workgroups. During horizontal pans the FP16 runner uses 4×8
workgroups to fit the narrow vertical edge strips. Regions below
12,000 pixels use four slices and 8×4 workgroups in both precisions.

The texture path uses the same normalized byte table as the planar
video input.

**Staging readback** — both texture and CPU paths start mapping immediately.
If a map is still pending after 1 ms, the pipeline asks the queue for
completion once. This can prompt Chromium to deliver a completed map
earlier. Only the map promise allows access to the bytes. The queue
check is advisory and never delays a fast map or replaces the timeout.

**WGSL texture updates** — the WGSL runner shares the renderer device.
Both planar and texture inference have a hard limit of 1,048,576 pixels
and 2048 pixels per side. Each 64-channel feature buffer must also fit
the device's storage binding limit, and the 4× output must fit a texture.
With 128 MiB bindings this allows 1,048,576 fp16 or 524,288 fp32 positions.
Before allocating textures or staging buffers the pipeline selects the
highest cap that fits after rounding the scaled width. If even 360p is
too wide it reduces the height further, keeping the aspect ratio.
Without an active runner the pipeline continues to draw the source into
the output texture and skips inference readbacks.
Two packed RGB buffers alternate as scan destination and previous input.
The engine caches conversion bindings per buffer and shares the feature
allocation across both. This avoids copying the full input after each scan
or dense pack. A scan stores every quantized RGB pixel and
returns a 40-byte header with change and content bounds, a candidate
displacement and a mismatch flag. Two 8×8 grids of bounding rectangles
add 2 KiB. One records changes against the previous frame and the other
records differences after applying the candidate shift. One staging slot
protects the scan until inference has been submitted to the same GPU
queue. The first result must finish before the slot is released so a
second priming pass cannot overwrite it. Subsequent scans may queue
behind inference while the renderer waits for its completion. A scan
can copy and unmap the bounds early, but waits for the preceding
presentation or failure before planning a change. If the preceding
runner has been disabled, the pending scan cannot submit to it.
GPU completion still controls phase timing and error handling. The first
frame, crop changes and recovery after a failed update require full
inference. Scanned frames intersect changes with the active crop and
hold an unchanged output immediately.

When both the partial and output Winograd pipelines are available,
30 consecutive dense scans of uncropped video enable a burst of up to
four full inferences. Dense means a single rectangle covering at least
75% of the input. A burst packs RGB directly and updates the previous
frame buffer without mapping change bounds. It can recompute unchanged
frames until the next scan. A scheduled letterbox check always takes
priority. A non-dense scan or invalidated presentation resets the streak.
The GPU queue orders the shared buffers. Each packed frame can submit
before the preceding GPU completion, but its staging slot stays claimed
until both that submission and the preceding completion. This bounds
the pipeline to two outstanding texture inferences.

The direct x4 path has 18 stride-one 3×3 convolutions. A change can affect
output within 18 input pixels. Each preceding layer needs one more pixel
of context, so the first convolution computes a 35-pixel margin and
the last computes 18. Coordinates stay relative to the entire crop to
preserve padding at image edges. The final shader writes only the affected
region to the persistent output texture. The renderer consumes it on the
next presentation. See [the A/B benchmark](docs/TESTING.md#real-esrgan-webgpu).

For horizontal and vertical pans of up to 16 input pixels, a sparse search
nominates a displacement. The scan must verify every overlapping RGB pixel
before reuse. With enough overlap, the engine shifts the unaffected interior
through a temporary texture allocated on the first pan. Each convolution
dispatch covers both border strips, including the new pixels and the
context needed on each side. A mismatch requires recomputing its whole
neighborhood. For each layer, the engine clips these additional regions
to the interior so the border and interior never write the same pixel.

The planner merges regions whose 35-pixel margins overlap and regions
that are cheaper to compute together. It falls back to the ordinary change
bounds when more than eight remain or the estimated saving is below 20%.
The shader checks each region's exact extent before writing either pixel
of a pair. All regions share a single dispatch per layer.

**Native frame reuse** — each pipeline retains up to three recent RGBA
inputs and corresponding native results within a combined 32 MiB budget.
An exact byte comparison after a quick rejection test allows identical
requests to share pending work or reuse a completed response. Input and
target dimensions must match. A repeated result already on screen also
requires the same crop position to skip presentation. Failed requests
and malformed results are discarded. Destruction clears the cache.

**Linux Vulkan updates** — for the bundled fp16 AnimeVideo graph, the
host reads convolution output `105` and fuses pixel shuffle, residual
addition, channel rounding and output scaling. The graph fingerprint
guards the blob name, dimensions and layer assumptions. The rounding
step preserves the ten explicit fraction bits of the original half-float
store, including ties to even for values that survive conversion to RGBA8.

On RADV, the same graph can use a specialized Winograd 4×4 matrix
multiplication shader. It keeps ncnn's transformed weights and dispatch
shape. Each pair of invocations computes four tiles across two groups of
four output channels. The outer loop stays rolled to keep the final fp16
conversion separate from the fp32 accumulation. The original pipeline
stays in place for incompatible layouts, cooperative matrices and
unsupported devices. The ncnn layer owns the replacement pipeline.

On RADV Navi 22 (device 0x73df), the same graph uses 16×4 workgroups
for the Winograd input transform, 32×1 for its output transform and
16×2 for packed PReLU and zero padding. These use ncnn's pack4 shaders
with the graph's fixed channel counts and rank. Spatial dimensions
remain dynamic for cropped frames. Each replacement keeps the original
pipeline if creation fails.

For the same Navi 22 graph with shaderFloat16 support, the host extracts
blob `56` after the first PReLU and pads it into two feature buffers.
Each of the 17 remaining convolutions runs the Winograd 2×2 input
transform, multiplication, inverse transform, bias and PReLU in one fp16
dispatch and alternates between the buffers. Only the interior changes,
so the one-pixel zero border survives every layer. This avoids the large
transformed buffers of the separate Winograd 4×4 passes, whose memory
traffic limited the GPU. Changing only the 4×4 multiplication to fp16
arithmetic was not faster. Initialization reads ncnn's 2×2 weights back
once and reorders them by convolution block. The output differs from the
4×4 path by fp16 rounding. Inputs below 24 pixels on either axis use the
regular extractor so ncnn can select its small-tile path.

The host compares the entire input with the last successful one. A
Winograd 4×4 tile may couple all four outputs along each axis through
rounding, which also covers the 2×2 tiles. The conservative dependency radius is one pixel for the first
convolution plus four for each of the remaining 17. The input window
includes the affected output and another radius of context, aligns
to the tile grid and allows for the fractional box filter. The postprocessor
uses full-frame coordinates and updates a persistent GPU output. A geometry
change, a failed update or a window covering at least 75% of the input
requires a complete pass.

The native client allows three concurrent requests. The staging pool uses
the same limit so a busy runner skips the frame before GPU readback.
A late readback cannot overtake a newer input already sent to inference.

The client snapshots each upload as a Blob. It reads responses of 1 MiB
or more through a Blob before accessing their bytes. This reduced the
time to receive full frames in Chromium. A host response can advertise
a revision with `X-Frame-Id`. Only a client holding the corresponding output
from the same endpoint sends `X-Frame-Base`. The host sends a rectangle
only when it can cover every change since that base. It retains eight
damage rectangles under the inference lock and sends their bounding
rectangle. Missing history or a full-frame union requires a full image.
The client checks the
base, bounds and exact byte count before applying it to a fresh copy.
The first presentation attempt consumes the packed rectangle. It uploads
just those rows when the exact base result is still displayed at the same
crop position. Cropped uploads include the crop's output offset. A different
base or crop requires the complete result. Cached frames keep their full
pixels without retaining a chain of earlier results or patch buffers.
Older hosts and clients continue to exchange full images.

**Runner Guard** — the failover policy (`src/core/realesrgan-runner-guard.ts`):
transient timeouts get a budget, permanent errors and
budget consumption disable the runner for this pipeline. Classifies via error codes on
rejections, never via message text. Transient is what is in
`REALESRGAN_TRANSIENT_ERROR_CODES` (`worker-timeout`,
`native-frame-failed`, `native-frame-timeout`).

**Runner Binding** — couples the selected runner with its death callback
for one pipeline class. Frames carry no model reference: the native host
has its model baked in and the WGSL engine runs its exported weights.

**Frame Decision** — the pure per-frame decision core
(`src/shared/realesrgan-frame-decision.ts`): letterbox sequence (verify →
expand → poll → observe → snap — the order carries the correctness),
target geometry (`planCropGeometry`), and stillframe hold gate. The trackers
stay with the readback strategy, which consumes decisions and
runs inference and presentation.

**Inference Path** — the pure decision
(`src/shared/realesrgan-inference-path.ts`), in which form a frame enters
inference (`tight-rgba | planar`). The readback strategy tags the unpacked
frame accordingly, and the tag selects `runFrameRgba` or `runFrame`.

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

**Auto-Cap** — the load control (`src/shared/realesrgan-auto-cap.ts`):
sustained overload steps the live inference height down the ladder
(and back up when there is headroom), without changing saved
settings. The active WGSL pipeline supplies an additional ceiling for
the current source and device. Diagnostics report the lower cap and
overload steps start there. A native runner retains its own limits.

**Letterbox** — the content detection (`src/shared/realesrgan-letterbox.ts`):
hysteretically adopted content rectangle, verified per frame against the bars;
only the content goes into inference. A shrink adopts the union of two
detections, so compression noise along the bar edge does not prevent it.
Content inside a bar expands the rectangle immediately and only as far as
needed. Shrinking an active crop again must save another 4% of the frame.

**Stillframe** — the fallback paths use sampled input hashes and a
geometry key (`src/shared/realesrgan-stillframe.ts`) to hold a repeated
frame. The WGSL texture and native RGBA paths use full pixel comparisons
as described above.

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

**GPU Fault** — a failure that retrying will not fix: a validation or
out-of-memory error in the first frame submitted after a pipeline build, or
more than three device recoveries within a minute. WebGPU reports such
errors asynchronously and still completes the submission, so the renderer
wraps that frame in error scopes and waits for them before it counts as
rendered. Errors in later frames are only logged. A fault uses the native
fallback where available. Otherwise the enhancer stops and does not restart
until fullscreen ends or the pipeline settings change.

**Presentation filtering** — the renderer checks the final texture against
the current canvas texture on every draw. At exactly twice the canvas size
on both axes, the area filter has weights [1, 7, 7, 1] / 16 per axis.
Two linear samples at ±0.625 source pixels from the output pixel center
reproduce these weights, giving four bilinear samples in total. Other
downscale ratios retain the adaptive grid. The shader specializes the
3×3 and 4×4 loops with constant bounds and uses the same sampling
function with dynamic bounds for mixed grids. Catmull-Rom combines the two
positive inner weights on each axis into one linear sample and keeps both
negative outer taps separate, giving nine bilinear samples. Hardware
interpolation can introduce small rounding differences.

**Native Session** — the Windows-side renderer session, managed by the
background (`NativeSession` machine) via the native messaging host.

**Anime4K accumulation precision** — fused multi-kernel conv groups and
their fused depth expansion accumulate in f16 (`mat4x4<f16>`,
`vec4<f16>` accumulators, f32 texture loads and stores) when the device
advertises `shader-f16`, and in f32 otherwise. The renderer requests
the feature when the adapter offers it. Single-kernel conv shaders use
f16 only on RDNA 2. On other adapters they stay in f32, so the M tiers
there stay bit-identical to the f32 build. Single-kernel depth expansion
always stays in f32. The vendor bundles group kernels for fusion by their
`// Name:` comments, so the WGSL minifier must keep them. Measured before
the RDNA 2 single-kernel path on RX 6750 XT (720p source, GPU
timestamps): VL 3.07→1.82 ms, UL 6.93→3.34 ms, M 1.27→1.25 ms. Pixel difference against the f32 build
on the golden fixture: RMSE ≈ 0.0004, p99 ≈ 0.0016 (VL/UL); M exact.

**Anime4K horizontal Winograd** — RDNA 2 WebGPU devices with shader-f16
use F(2,3) on each row of eligible M, VL and UL hidden convolutions. Each
input texture supplies both the positive and negative rectified taps
of a complete 3×3 kernel. The shader generator transforms the weights
once. Each invocation loads four adjacent values per row and computes
two adjacent output pixels with four matrix products per row and sign
instead of six. A 4×8 workgroup still covers 8×8 pixels. Texture loads
use the usual edge clamping. The first layer, depth expansion, other 1×1
output layers, unsupported layouts and other adapters retain direct convolution.
Reordering fp16 arithmetic changes rounding. The golden test compares
the result to the official GLSL reference.

## Anime4K double-pass modes

**Selectable modes and preset graphs** — Users choose from six Anime4K
modes: A, B, C, AA, BB and CA. `preset-graph.json` holds nine graphs.
The modes AA, BB and CA run the graphs AA_FAST, BB_FAST and CA_FAST.
The full-quality graphs AA, BB and CA stay as references for the golden
tests and benchmarks. Stored settings that name a retired `_FAST` mode
are read as the matching mode without the suffix.

**Fast graphs** use the same step lists as the full-quality graphs.
Steps up to and including the first Upscale or DenoiseUpscale step run
at the selected quality tier. All later steps run one tier lower: UL
runs as VL, VL runs as M, and M stays M because the repository has no S
tier.
ClampHighlights does not depend on the tier.

Fast graphs insert AutoDownscalePre directly after the first Upscale or
DenoiseUpscale step when a Restore or RestoreSoft step follows. The
scheduler runs that step only when the current width and height both
exceed the target width and height. It then resizes the texture to the
target size and passes that size as params. The scheduler skips the
step in all other cases. The full-quality graphs do not contain
AutoDownscalePre.

The extension requests the fast graph from the native Windows host and
falls back to the full-quality graph when the host does not advertise
it. The native fast graphs contain only the tier rule and do
not contain the AutoDownscalePre step.
