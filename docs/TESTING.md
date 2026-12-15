# Testing

## Automated checks

```
npm ci
npm run lint
npm run typecheck
npm test
npm run test:prod
npm run build:all
npm run check:bundle-sizes
npm run test:e2e:install
npm run test:e2e
```

Run both unit-test configurations: `npm test` enables the test hooks, while
`npm run test:prod` checks the production branches with those hooks compiled out.
CI runs both configurations.

The TS suite checks all 18 preset graphs, physical Auto sizing, legacy-settings migration, backend forcing/fallback, strict native messages, 128-bit nonce validation, storage-change routing, and orphan-session selection. Chrome and Firefox E2E are mandatory in CI. CI runs Chrome with
`E2E_HEADED=1` and `ANIME4K_REQUIRE_E2E_CAPABILITIES=1`, so unavailable WebGPU
or Fullscreen support fails the run. Local headless Chrome runs skip the GPU
presentation cases. The build gate rejects lazy JS chunks over 750 KiB.

## Shader golden tests

Compare all 18 production WebGPU and D3D11 graphs against the pinned official Anime4K GLSL (FFmpeg/libplacebo/Vulkan). Nine additional 4x cases run AA, BB, CA in every quality with their second upscale pass:

```
python tests/golden/run_shader_golden.py --native-exe native/build/bin/Release/Anime4K.Golden.exe --report artifacts/shader-golden-report.json
```

Browser E2E fixtures are local (no streaming service). They cover same-origin/CORS media, iframes, dynamic video replacement, auto fullscreen, DOM subtitles, navigation, and teardown.

## Real-ESRGAN WebGPU

Use a Vulkan GPU with WebGPU timestamp queries and the Playwright Chromium
installed by `npm run test:e2e:install`. From the repository root, compare a
local Git revision with the working tree using the same exported weights.

```sh
PLAYWRIGHT_BROWSERS_PATH=.tmp/ms-playwright node tests/bench/realesrgan-ab.mjs f1d39e4 853 480 30 --direct
PLAYWRIGHT_BROWSERS_PATH=.tmp/ms-playwright node tests/bench/realesrgan-ab.mjs f1d39e4 853 480 30 --fp32
```

For a pixel-exact 720p comparison, run both commands below. The first
samples output hashes and the second checks every output. Hashing happens
outside the timer, but the additional readbacks can affect GPU clocks and
subsequent timings. Keep the two measurements separate. Direct WebGPU
reports use the `-direct` suffix for fp16.

```sh
PLAYWRIGHT_BROWSERS_PATH=.tmp/ms-playwright node tests/bench/realesrgan-ab.mjs f1d39e4 1280 720 30 --direct
PLAYWRIGHT_BROWSERS_PATH=.tmp/ms-playwright node tests/bench/realesrgan-ab.mjs f1d39e4 1280 720 30 --direct --hash-all
```

The `repeat` median measures only the first duplicate after a change.
Use `mixed.speedup` for the five-step sequence and `clip.speedup` for
a decoded video. Both ratios use total wall time across measured frames.
The comparison includes all working tree changes since the chosen commit.

The benchmark first zooms into the bundled preview image with a fractional
inset of 0.75 horizontal pixels per side per frame. This forces widespread
changes on consecutive frames. It then measures a separate one-pixel pan
and cycles through a pan, two identical repeats, a 32×16 patch and a
one-pixel corner change. A separate series updates four 16×16 corner
patches at once. Five warmup cycles precede each series. Wall time runs from
pipeline encoding to staging release and queue completion. It excludes
input upload, video decoding, display and shader compilation. GPU time
sums timestamped compute passes, including change detection. An already
held frame can have zero compute passes on the baseline.

The JSON reports under `artifacts/realesrgan-ab-*.json` contain all
samples, medians, the source image and weight file fingerprints for WebGPU
and SHA-256 hashes of the first and last outputs per
case. Additional hashes check horizontal and vertical pans, changes
inside a pan and near its borders, letterbox adoption, distant cropped updates and
expansion. A mismatch fails the run. Use the wall times for user-facing
comparisons. GPU-only speedups on duplicate inputs do not predict playback FPS.
For the mixed sequence, sum all timed wall samples for `full`, `repeat`,
`held`, `local` and `edge` in each variant and divide the baseline sum by
the working-tree sum. The `mixed` field reports both totals and their ratio.
The independent zoom, pan and four-corner series are excluded.

Append `--hash-all` to any of the three browser commands for a separate
correctness run. The `-hash-all.json` reports compare every output,
including warmup frames and all letterbox transitions. Reading back each
output between frames can change GPU clock behavior, so use the regular
reports for timing.

The WebGPU correctness run also checks two direct runner inputs, packed
RGBA and planar RGB, against their respective baseline outputs. See
`bufferHashes` for dimensions and hashes. FP16 cases use even heights
because the original three-channel FP16 input binding has a byte count
indivisible by four when both dimensions are odd. The improved engine
binds all four padded channels. FP32 tests include odd heights.

### Winograd on RDNA 2

The default FP16 runner can use Winograd for even and odd texture crops
on RDNA 2. A single change rectangle covering at least 75% of a crop of
12,000 pixels or more triggers a complete update when the feature plane
including the zero border fits within 1,048,576 positions. Larger planes
use unpadded direct convolution. The first layer always uses direct
convolution. The last layer can use a separate Winograd shader that
omits activation and handles both odd and even sizes.
Use `--direct` in the A/B test for the original pixel-exact comparison.
When Winograd is available, the A/B report gets a `-winograd` suffix.
The strict A/B command still writes its report and exits with status 1
on a hash mismatch. Inspect numerical differences separately.

```sh
export PLAYWRIGHT_BROWSERS_PATH=.tmp/ms-playwright
export REALESRGAN_CLIP=path/to/video.mp4
node tests/bench/realesrgan-ab.mjs f1d39e4 640 480 1732
node tests/bench/realesrgan-winograd.mjs --verify > quality.jsonl
node tests/bench/realesrgan-winograd.mjs > timing.jsonl
```

The first command measures the pipeline. The following measurements
through the 853×480 run predate Winograd in the output convolution.
On the same 640×480 clip
described below, a paired RX 6750 XT run took 79.59 s for the original
revision and 24.27 s for the Winograd-enabled working tree across
1,732 measured frames. The total time ratio was 3.28×. Three
optimized frames exceeded 1/29 s. The slowest took 40.23 ms. Both sampled output hashes
changed relative to the original direct convolution. The benchmark
excludes decoding, input upload and display.

A separate paired run alternated the old complete-only policy and the
75% threshold on the same inputs. The threshold changed the path for
321 of 1,732 timed frames. Mean pipeline latency on these frames fell
from 19.85 to 14.14 ms. The two totals were 26.29 and 24.55 s. In a
separate readback run all 1,737 pipeline outputs matched full Winograd
inference, with 99.93% of RGB bytes within one level of the original
revision and a maximum difference of 8. These are clip-specific results.

The other commands isolate the engine. Each creates two instances,
disables Winograd on the first, alternates execution order, and discards
ten warmup pairs. The `ms` array always lists direct then Winograd.
Verification uses every decoded frame, compares RGB bytes, requires
opaque alpha and records both output hashes. Histogram index i counts
channels differing by i levels. Timing uses every 29th frame starting
at frame index 5, with three passes per batch of 60 images and no
readback. The engine test uses complete frames and bypasses the
pipeline's change detection, cropping and partial updates.

For odd dimensions, set `REALESRGAN_WIDTH` and `REALESRGAN_HEIGHT` for
the engine test. Add `--sample` to `--verify` to check the same 60
frames as the timing run. The readback strips row padding before
hashing pixels and building histograms. For example, run both commands
with the video and browser paths set as above.

```sh
REALESRGAN_WIDTH=853 REALESRGAN_HEIGHT=480 node tests/bench/realesrgan-winograd.mjs --verify --sample
REALESRGAN_WIDTH=853 REALESRGAN_HEIGHT=480 node tests/bench/realesrgan-winograd.mjs
```

On the RX 6750 XT, the following means cover 180 paired engine timings per
size. RGB statistics compare 60 distinct frames per size against direct
FP16 inference. The 853-pixel inputs were scaled from the same source.

| Input | Direct ms | Winograd ms | Ratio | RGB within one level | Maximum RGB difference |
| --- | ---: | ---: | ---: | ---: | ---: |
| 853×480 | 25.02 | 17.87 | 1.40× | 99.947% | 6 |
| 640×479 | 18.71 | 13.35 | 1.40× | 99.935% | 9 |
| 853×479 | 25.02 | 17.79 | 1.41× | 99.947% | 7 |
| 640×480 | 18.76 | 12.91 | 1.45× | 99.935% | 6 |

A separate 853×480 pipeline run on the same clip compared `f1d39e4`
with the odd-size shader enabled. For 1,732 frames after five warmups,
the original took 108.18 s and the optimized pipeline took 32.05 s
(3.38×). The slowest optimized frame took 30.22 ms. Decode, input
upload and display are excluded. Both sampled hashes changed. A second
pass compared each of the 1,737 outputs to full-frame direct FP16
inference. Across RGB channels, 99.946% differed by at most one level,
the maximum was nine levels and PSNR was 59.13 dB. The two sampled
hashes of the direct engine matched the original pipeline. Reproduce
the timing with `node tests/bench/realesrgan-ab.mjs f1d39e4 853 480 1732`
using the same environment as above.

### Winograd output convolution

The 64-to-48 output convolution now runs without PReLU in six groups
of eight channels on the dense RDNA 2 path. A paired 853×480 test
alternated the previous and current paths on each of 1,732 frames.
Total processing time fell from 32.037 to 31.560 s. GPU timestamps
totaled 28.911 and 28.278 s. The timing excludes initialization.

A separate run of the same 853×480 pipeline command against `f1d39e4`
took 106.919 and 31.468 s (3.40×). The optimized mean was 18.17 ms.
Both sampled output hashes changed. Comparing all 1,737 frames including
warmups to independent direct FP16 inference gave 59.05 dB PSNR,
99.942% of RGB bytes within one level and a maximum difference of nine.
The two sampled hashes on each side matched the quality run. The input
upload, video decode and display are outside these measurements.

### Sustained WebGPU throughput

Use the following command to compare the original and current pipelines
with the same preloaded frames and the same GPU completion boundaries.

```sh
PLAYWRIGHT_BROWSERS_PATH=.tmp/ms-playwright REALESRGAN_CLIP=path/to/video.mp4 node tests/bench/realesrgan-ab.mjs f1d39e4 853 480 1732 --stream
```

The five warmups run in their own batch. The first measured frame runs
alone for hashing. Subsequent batches contain up to eight frames. Each
timer includes the GPU texture copy, analysis, inference and final queue
drain. Decoding, CPU uploads, display and hashing are excluded.
The `-stream.json` report stores elapsed milliseconds per batch in
`samples.clip` and the matching counts in `batchSizes`. The results
table compares median batch times divided by each batch's frame count.
Use `clip.speedup` for the overall ratio. This measures throughput with
inputs ready, not the latency of an individual frame at playback.
Checking every hash would serialize the queue, so `--hash-all` is a
separate non-streaming run. As in the single-frame benchmark, a hash
difference writes a report and sets exit status 1.

Before adding the zero border, on a Radeon RX 6750 XT with Chromium
159.0.8154.6, the 1,732 frames
at 853×480 took 102.201 s on `f1d39e4` and 30.497 s with the optimized
pipeline (3.35×, 3412×1920 output). Both sampled hashes on each side
matched the corresponding single-frame run.

A separate paired run isolated the effect of releasing the staging slot
after submission. Alternating the execution order across 217 blocks
reduced total time from 31.584 s to 30.668 s (2.99% higher throughput).
The queued path was faster in 213 blocks. A separate pixel comparison
found identical serial and queued outputs on all 1,737 frames including
warmups. The 3.35× measurement already includes this change.

### Zero borders on RDNA 2

The two feature buffers now preserve a zero border so Winograd can
read 4×4 tiles without testing each input address. At 853×480 each
buffer stores 856×482 positions. In a paired comparison against the
previous queued pipeline, the same 1,732 frames took 30.831 s without
the border and 28.428 s with it. The padded path won all 217 alternating
blocks, increasing throughput by 8.45%. Separate GPU comparisons matched
every output pixel for all 1,737 frames including warmups. Five additional
mixed workloads matched across 720 texture and 40 buffer hashes in total.

The sustained command above took 102.173 s for `f1d39e4` and 28.156 s
for the padded pipeline on the RX 6750 XT (3.63×). The first and last
measured hashes on both sides matched their respective earlier results.
The benchmark reports a hash mismatch between direct and transformed
inference. The paired zero-border comparison isolates this latest change.

For a complete 853×480 Winograd frame, 427×240 tiles each have 16
transformed positions. Across sixteen 64-channel layers and one 48-channel
layer, each position requires 1,072 dot products of length 64. Counting
64 multiplications and 63 additions gives 223.23 billion operations per
frame. At the [RX 6750 XT rated FP16 vector peak](https://www.amd.com/en/products/graphics/desktops/radeon/6000-series/amd-radeon-rx-6750-xt.html)
of 26.62 TFLOP/s these products alone would take 8.39 ms, excluding
transforms, the first layer and memory traffic. This estimate applies to
the current dense algorithm. Reusing earlier results can reduce the work.

### Partial Winograd updates

On the padded path, a single change rectangle below 75% coverage can
use Winograd when it spans at least 65,536 positions and both sides are
at least 128 pixels. The following comparison alternates full refreshes
and moving windows of 256–257 by 256–258 input pixels. It requires exact
agreement with an independent full-frame Winograd engine. With the clip
and browser environment set as above, run

```sh
REALESRGAN_WIDTH=853 REALESRGAN_HEIGHT=479 node tests/bench/realesrgan-winograd.mjs --patches --verify --sample
REALESRGAN_WIDTH=640 REALESRGAN_HEIGHT=480 node tests/bench/realesrgan-winograd.mjs --patches --verify --sample
```

Both sizes matched on all 60 sampled frames each. In a separate pipeline
test, a fixed window showed consecutive video frames while the surrounding
image retained the first frame. The control used the original video.
Each run on the RX 6750 XT used 853×480 input, five warmups and 160
measured frames. Both implementations processed each block of eight
frames in alternating order. Times include GPU copies and queue drain,
excluding decoding, upload, readback and presentation.

| Window | Previous zero-border pipeline | Partial Winograd | Ratio |
| --- | ---: | ---: | ---: |
| Left half, 427×480 | 2.303 s | 1.566 s | 1.47× |
| Vertical strip, 205×480 | 1.371 s | 0.989 s | 1.39× |
| Bottom right, 323×325 | 1.425 s | 1.044 s | 1.36× |
| Wide, 711×401 | 3.508 s | 2.581 s | 1.36× |
| Center, 511×289 | 2.082 s | 1.642 s | 1.27× |
| Unmodified video | 2.670 s | 2.654 s | 1.01× |

These are workload-specific improvements over the preceding version.
In a separate comparison including warmups, 989 of 990 outputs matched
full-frame Winograd exactly. On the remaining frame the scan found two
separate regions and selected direct convolution. That frame differed
at 218,138 output pixels. Against full direct FP16 over all 990 frames,
99.918% of RGB bytes differed by at most one level, the largest error
was seven levels and PSNR was 58.42 dB.

### Winograd product order

The shader now evaluates transformed products column by column. The
weights and the summation order for each individual tap are unchanged.
In an isolated 853×480 layer test on the RX 6750 XT, the two GPU timestamp
medians were 0.791 and 0.792 ms for row order and 0.776 and 0.778 ms for
column order. The test ran 48 permutations in forward and reverse order
on synthetic features with the weights of the second layer.

On the full clip, both variants processed the same 1,732 frames after
five warmups. The first variant alternated across 217 blocks of up to
eight frames. Row order took 28.528 s and column order took 28.047 s
(1.72% higher throughput). Column order was faster in 211 blocks. The
median of the paired speed ratios was 1.016. GPU timestamp totals were
26.819 and 26.429 s. These results isolate the order change on top of
partial Winograd updates.

Separate comparisons matched every output pixel on all 1,737 frames
including warmups and on both sets of 60 moving-window samples. The
sustained command above took 103.244 s for `f1d39e4` and 27.834 s for the
complete optimized pipeline (3.71×). Each side's sampled hashes matched
the corresponding earlier single-frame comparison. Original and optimized
hashes still differ because of FP16 Winograd rounding.

### Winograd workgroup scheduling on RDNA 2

The dense Winograd shader uses 64×1 workgroups and packs the eight
channel-group dispatches into the X dimension. Consecutive workgroups
therefore process the same spatial rows for different output groups
instead of sweeping the full frame group by group. The shader computes
the same per-tile values in the same order. A 640×480 full-frame engine
probe produced the same SHA-256 output before and after the change when
reading the output texture through row padding.

On the RX 6750 XT the full 1280×720 engine case fell from 47.57 to
32.42 ms GPU time in synthetic probes with preloaded input, a ratio of
1.47×. The pipeline report
`artifacts/realesrgan-ab-1280x720-winograd.json` contains 30 iterations
against `f1d39e4` with Winograd enabled. Continuous zoom fell from
140.67 to 35.44 ms (3.97×), and the mixed sequence from 16.824 to
0.888 s (18.94×). The sampled hashes differ from the direct baseline
because of the existing FP16 Winograd rounding. The command is
`PLAYWRIGHT_BROWSERS_PATH=.tmp/ms-playwright node tests/bench/realesrgan-ab.mjs f1d39e4 1280 720 30`
and the report exits with status 1 on the expected hash difference.

### Explicit vector accumulation on RDNA 2

A follow-up comparison kept the column order and replaced each matrix
product with four vector FMAs, starting at matrix column 3. The layer
probe screened 15 accumulation and loop variants in both orders.
The selected variant matched every FP16 value of the reference layer.
The complete pipeline compared every output pixel on 1,732 measured
frames against the previous column shader in a separate quality run.
No pixel differed. This comparison isolates the FMA change and does
not establish exact agreement with the original direct convolution.

With the same eight-frame alternating protocol at 853×480, average
time fell from 16.2376 to 16.1754 ms per frame (0.38% higher throughput).
A bootstrap over 108 adjacent block pairs gave a 95% interval of
0.22% to 0.56% higher throughput within this run. The final four
frames count toward elapsed time and are excluded from that interval.
A shorter 720-frame run measured 0.64% higher throughput. The device,
driver and workload can affect these small differences.

### Adaptive full-frame submission on RDNA 2

After 30 consecutive dense scans, the pipeline can skip up to four
bounds readbacks before scanning again. The unchanged crop detection
interval takes priority. Each skipped scan still packs the complete
source, updates the previous RGB buffer and submits all model layers.
The slot release waits for submission and for the preceding frame's
completion. When the video becomes still, up to four frames can incur
unnecessary full inference before the next scan detects the hold.

The paired 853×480 comparison used the same Winograd implementation
on both sides. The control used the previous scan on every frame. The
candidate packed 1,365 frames without CPU readback. The 1,732 timed
frames took 27.753 s and 26.792 s respectively, yielding 3.59% higher
throughput. The 95% bootstrap interval within the run was 3.42–3.75%
using 5,000 resamples of 108 pairs of adjacent eight-frame blocks.
The final four frames contribute to elapsed time only. The separate
quality comparison found no differing output pixels, including on the
five warmup frames. This measures the queue change on the test clip,
without changing the comparison against direct FP16 inference.

### Decoded video

Set `REALESRGAN_CLIP` to a local video to replace the preview sequences
with consecutive decoded frames. This WebGPU test needs FFmpeg. For
example, these commands use a 640×480 clip with 1,737 frames. The last
argument before the flags counts the measured frames after five warmups.

```sh
export PLAYWRIGHT_BROWSERS_PATH=.tmp/ms-playwright
REALESRGAN_CLIP=path/to/video.mp4 node tests/bench/realesrgan-ab.mjs f1d39e4 640 480 1732 --direct
REALESRGAN_CLIP=path/to/video.mp4 node tests/bench/realesrgan-ab.mjs f1d39e4 640 480 1732 --direct --hash-all
```

Use the source dimensions to avoid rescaling. Each run decodes once
to a temporary RGBA file shared by both variants (about 2 GiB in the
example). The file is removed after the run. The benchmark records
SHA-256 for the source and decoded data. Frame fetches and input uploads
are outside the clock. The `clip` field in
`artifacts/realesrgan-clip-*.json` reports total measured pipeline time
and its ratio. The `results` field compares medians. Reading back every
output changes GPU scheduling, so keep the timing and verification
reports separate.

On the RX 6750 XT, a single FP16 comparison used a 59.9 s local H.264
fixture at 29 fps. FFmpeg n9.1 decoded all 1,737 frames at their original
640×480 size. Both variants produced 2560×1920. The source SHA-256 was
`b1e4edae27acef4926a6748bdaaea2096a82d85c959a5234889408af0ecc92b4`.
The input video is not bundled. The first five frames warmed up each variant.

| WebGPU FP16 | Total | Mean | Median | 95th percentile | Over 1/29 s |
| --- | ---: | ---: | ---: | ---: | ---: |
| f1d39e4 | 82.23 s | 47.48 ms | 46.38 ms | 57.70 ms | 1,732 |
| Direct convolution | 33.38 s | 19.27 ms | 19.27 ms | 19.40 ms | 0 |

The ratio of total times was 2.46×. The 95th percentile uses the nearest
rank. Each optimized pipeline call took less than the 34.48 ms frame
interval. This measures processing time for preloaded inputs. It does
not establish the number of frames actually displayed during playback.

The separate `--hash-all` run matched the timing run's SHA-256 hashes
for the decoded input and model weights. All 1,737 output pairs had
identical SHA-256 hashes, including the five warmup frames.

To estimate reuse across consecutive frames with Python and NumPy, run

```sh
python3 tests/bench/realesrgan-reuse.py path/to/video.mp4 artifacts/realesrgan-clip-640x480.json
```

The script checks the decoded input hash and compares each measured
frame with its predecessor at the same coordinates. Each 3×3 convolution
expands the changed mask by one pixel in every direction. Assume a free
cache of all 18 previous feature maps and recompute every affected site.
Weight each layer by 18 × input channels × output channels per site.
This model skips 30.97% of direct convolution work on this clip. The
remaining 454.82 trillion operations in a 0.8223 s target would require
553.09 TFLOP/s. This is an operation estimate, not a measured speedup.
It excludes motion compensation, coincidentally equal activations,
alternative convolution algorithms and cache overhead.

To include arbitrary integer translations within the previous frame,
run the following in Bash with GCC and OpenMP. Compare the SHA-256 in
`motion.sha` with the timing report's `rgbaSha256` before using the counts.

```bash
set -o pipefail
g++ -std=c++17 -O3 -fopenmp tests/bench/realesrgan-motion.cpp -o .tmp/motion
ffmpeg -nostdin -loglevel error -xerror -i path/to/video.mp4 -map 0:v:0 \
  -vf scale=640:480 -fps_mode passthrough -threads 1 -frames:v 1737 \
  -pix_fmt rgba -f rawvideo - | tee >(sha256sum > .tmp/motion.sha) | \
  OMP_NUM_THREADS=6 .tmp/motion 640 480 5 1732
```

The 18 counts describe sites with no matching neighborhood fingerprint
anywhere in the previous frame, per layer. The tool recursively hashes
3×3 neighborhoods with zero padding. A 64-bit collision can overestimate
reuse, so this is an optimistic estimate only. Never use these fingerprints
to accept a cached output. On the same clip, weighting the counts as above
leaves 443.24 trillion operations. This would skip at most 32.73% of
direct convolution work in this model, an additional 1.76 percentage
points over fixed positions. Search and data movement are assumed free.


### Native variant

The native variant starts separate baseline and working-tree Linux
hosts, recording the SHA-256 of each binary. Set `REALESRGAN_BASELINE_HOST`
to the binary saved from the baseline build. To reproduce that build
from the current checkout with ncnn already available, use a temporary
source directory.

```sh
mkdir -p .tmp
base=$(mktemp -d "$PWD/.tmp/sr-baseline-XXXXXX")
git archive f1d39e4 native/linux-host native/include native/src/common models/realesrgan/ncnn | tar -x -C "$base"
mkdir -p "$base/native/spike"
ln -s "$PWD/native/spike/third_party" "$base/native/spike/third_party"
cmake -S "$base/native/linux-host" -B "$base/build" -G Ninja -DCMAKE_BUILD_TYPE=Release
cmake --build "$base/build" --target aniwebscale-ncnn-host -j4
export REALESRGAN_BASELINE_HOST="$base/build/aniwebscale-ncnn-host"
cmake --build native/linux-host/build --target aniwebscale-ncnn-host -j4
python3 tests/host-animevideo-output.py
PLAYWRIGHT_BROWSERS_PATH=.tmp/ms-playwright node tests/bench/realesrgan-ab.mjs f1d39e4 853 480 30 --native
```

The Python test compares complete images at several sizes, including
odd dimensions, corner pixels, changed output geometry and requests with
missing or stale base IDs. It saves both hashes and transfer sizes to
`artifacts/realesrgan-host-parity.json`.

The browser run exercises the real loopback transport with a 1920×1080
target. It measures the zoom, a continuous pan, alternating 32×16 center updates
and single-pixel corner updates, then a repeating three-frame loop. Each
series has five warmups. The JSON separates total pipeline time from the
inference stage (lookup, host request on a miss and response), counts
requests and patches, and reports response payload bytes. A cache hit
avoids the host entirely. The test checks all three loop outputs. Both
variants fail on dropped frames.

### Reference measurement against `f1d39e4`

Two runs per backend used Chromium 159.0.8154.6 on a Radeon RX 6750 XT
on December 12, 2026. The input was 853×480. WebGPU produced 3412×1920
and the native host produced 1920×1080. Each row compares the median
of 60 pipeline times (30 per run) in each variant. The last two columns
show the speedups computed separately for each run. Preserve the first
JSON file with a `-1` suffix before starting the second run.

| Backend | Sequence | Baseline (ms) | Optimized (ms) | Speedup | Run 1 | Run 2 |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| WebGPU FP16 | Continuous zoom | 66.12 | 25.61 | 2.58× | 2.50× | 2.61× |
| WebGPU FP16 | One-pixel pan | 61.91 | 5.53 | 11.19× | 7.22× | 11.05× |
| WebGPU FP16 | Four corner patches | 59.75 | 5.51 | 10.84× | 11.01× | 10.62× |
| WebGPU FP16 | Pan after local edits | 61.59 | 14.00 | 4.40× | 4.48× | 4.30× |
| WebGPU FP16 | Center patch | 65.93 | 4.44 | 14.85× | 15.24× | 14.54× |
| WebGPU FP16 | Corner pixel | 60.20 | 3.40 | 17.71× | 18.01× | 17.54× |
| WebGPU FP16 | First repeat | 60.57 | 1.18 | 51.33× | 51.54× | 50.39× |
| WebGPU FP16 | Second repeat | 3.73 | 1.17 | 3.19× | 3.18× | 3.19× |
| WebGPU FP32 | Continuous zoom | 121.86 | 47.83 | 2.55× | 2.54× | 2.55× |
| WebGPU FP32 | One-pixel pan | 116.89 | 9.77 | 11.96× | 11.93× | 11.97× |
| WebGPU FP32 | Four corner patches | 116.94 | 8.67 | 13.49× | 13.43× | 15.32× |
| WebGPU FP32 | Pan after local edits | 117.55 | 19.34 | 6.08× | 6.05× | 6.04× |
| WebGPU FP32 | Center patch | 124.75 | 4.46 | 28.00× | 27.93× | 28.10× |
| WebGPU FP32 | Corner pixel | 116.07 | 3.40 | 34.19× | 34.12× | 34.34× |
| WebGPU FP32 | First repeat | 116.37 | 1.18 | 98.20× | 97.70× | 99.23× |
| WebGPU FP32 | Second repeat | 3.88 | 1.17 | 3.32× | 3.30× | 3.30× |
| Native Vulkan | Continuous zoom | 102.24 | 58.80 | 1.74× | 1.74× | 1.73× |
| Native Vulkan | One-pixel pan | 101.38 | 58.87 | 1.72× | 1.74× | 1.71× |
| Native Vulkan | Center patch | 101.39 | 37.88 | 2.68× | 2.69× | 2.65× |
| Native Vulkan | Corner pixel | 101.58 | 17.08 | 5.95× | 5.90× | 5.99× |
| Native Vulkan | Three-frame loop | 101.28 | 3.39 | 29.85× | 30.08× | 29.42× |

Across both runs the mixed sequence ran 10.68× faster in FP16 and
16.07× faster in FP32, based on the totals over 300 frames per variant.
The first repeat reuses a verified matching output while the baseline
still recomputes it. Both implementations reuse the second repeat.
The native loop made zero host requests after warmup. Both native
runs used the optimized RADV shader on 17 layers. None of these reuse
cases estimates throughput on continuously changing video.

Separate `--hash-all` runs matched all 879 pipeline output pairs by
SHA-256 (352 each for WebGPU FP16 and FP32, 175 for native Vulkan)
and 16 direct WebGPU buffer output pairs. The direct host comparison
matched 80 more pairs, including 31 patch responses. No inference
throughput claim is based on repeats or cache hits.

Before using narrower FP16 workgroups on horizontal pans, the median
time for a pan after edits was 17.13 ms. It was 14.00 ms with 4×8 workgroups.
The FP16 mixed mean dropped from 5.31 to 4.80 ms. The pure FP16 pan
varied between 5.51 and 8.68 ms in the two runs. The unchanged FP32
path also varied across measurements. Its mixed mean was 5.47 ms in
the previous runs and 6.06 ms here. Each speedup above uses the baseline
from the same browser session.

The 1280×720 direct FP16 report in `artifacts/realesrgan-ab-1280x720-direct.json`
measures 150 frames per mixed workload against `f1d39e4`. The mixed
sequence improved from 16.63 s to 0.91 s (18.29×). A repeated frame
improved from 135.84 to 1.20 ms (113.44×), which is the only tested
case above 100×. Continuous zoom took 54.25 ms instead of 140.47 ms
(2.59×), and the full update took 20.42 ms instead of 141.20 ms (6.91×).
All sampled output hashes and direct buffer hashes matched.

A 100× FP16 zoom speedup would require 0.661 ms per frame. For the current
direct convolution algorithm, the [18 layers](../src/shared/generated-wgsl-sr.ts)
require approximately `2 × 853 × 480 × 9 × (3 × 64 + 16 × 64² + 64 × 48)`
floating-point operations per frame, counting a multiply-add as two operations
and ignoring channel padding, bias, activation and memory traffic. That would
require about 767 TFLOP/s at the target latency.
[AMD rates this card](https://www.amd.com/en/products/graphics/desktops/radeon/6000-series/amd-radeon-rx-6750-xt.html)
at 26.62 TFLOP/s peak FP16 vector throughput. This estimate applies only to a
full direct convolution at this input size. Other algorithms and verified
partial updates have different operation counts.

## Linux native host (ncnn/Vulkan)

The optional Linux RealESRGAN host has its own golden tests and benchmarks (all
run against the built `native/linux-host/build/aniwebscale-ncnn-host`):

```
python3 tests/host-target-downscale.py                       # fp16 identity/box/tiled
ANIWEBSCALE_NO_FP16=1 ANIWEBSCALE_FP32_BUDGET_MS=0 python3 tests/host-target-downscale.py
python3 tests/host-http-transport.py                         # HTTP vs stdin parity
ANIWEBSCALE_NO_FP16=1 python3 bench/wall-probe-e2e-sizes.py  # 15 fps budget
npm run bench:ncnn                                           # isolated GPU benchmark
```

Details, flags and environment variables are in
[`native/linux-host/README.md`](../native/linux-host/README.md).

The `generate:pixels-wasm` build step needs the `wasm32-unknown-unknown` Rust
target. System toolchains without rustup keep a previously built
`wasm/pixels.wasm` with a warning; CI (`--check`) still requires a real rebuild,
so install the target (`rustup target add wasm32-unknown-unknown`) before
releasing.

## Hardware performance (native Windows only)

Run the bounded native acceptance benchmark on an RX 6750 XT:

```
.\native\scripts\run-benchmark.ps1 -BinaryDirectory .\native\build\bin\Release -WarmupFrames 3 -SampleFrames 30 -OutputPath .\artifacts\native-rx6750xt-benchmark.json
```

The checked-in [RX 6750 XT report](../artifacts/native-rx6750xt-benchmark.json) passed 15/18 canonical combinations. `AA/UL`, `BB/UL`, `CA/UL` are explicit high-load profiles outside the 24 FPS baseline.

## Resource-cycle test

Enter and leave player fullscreen 20 times, changing presets, navigating, closing the window, terminating the renderer. Verify: only one overlay, DOM styles restored, no popup or tab movement, native processes exit, VRAM and handle counts return to baseline.
