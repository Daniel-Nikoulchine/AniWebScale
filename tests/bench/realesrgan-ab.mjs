import { startHost } from './realesrgan-host.mjs';
import { chromium } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import webpack from 'webpack';

const baseline = execFileSync('git', [
  'rev-parse', '--verify', '--end-of-options', (process.argv[2] ?? 'f1d39e4') + '^{commit}',
], { encoding: 'utf8' }).trim();
const width = Number(process.argv[3] ?? 853);
const height = Number(process.argv[4] ?? 480);
const iterations = Number(process.argv[5] ?? 30);
const warmup = 5;
const direct = process.argv.includes('--direct');
const fp32 = process.argv.includes('--fp32');
const native = process.argv.includes('--native');
const hashAll = process.argv.includes('--hash-all');
const capArgument = process.argv.find(argument => argument.startsWith('--cap='));
const cap = capArgument ? Number(capArgument.slice('--cap='.length)) : null;
if (cap !== null && !(Number.isSafeInteger(cap) && cap > 0)) throw new Error('The cap must be a positive integer');
const video = process.env.REALESRGAN_CLIP;
const stream = process.argv.includes('--stream');
if (stream && (!video || hashAll)) throw Error('Streaming requires REALESRGAN_CLIP without --hash-all');
if (![width, height, iterations].every(value => Number.isSafeInteger(value) && value > 0)) {
  throw new Error('Dimensions and iteration count must be positive integers');
}
if (native && video) throw new Error('The decoded video benchmark requires WebGPU');
const baselineHost = process.env.REALESRGAN_BASELINE_HOST;
if (native && !baselineHost) throw new Error('Set REALESRGAN_BASELINE_HOST to the host built from the baseline revision');
if (native && fp32) throw new Error('Use the native host environment to select native precision');
const preview = await readFile('public/preview/onepiece-soft.webp');
const weights = await readFile('models/realesrgan/realesrgan-wgsl-weights.bin');
await mkdir('.tmp', { recursive: true });
const path = await mkdtemp(resolve('.tmp/sr-ab-'));

async function decodeVideo(source) {
  const raw = resolve(path, 'frames.rgba');
  execFileSync('ffmpeg', [
    '-nostdin', '-loglevel', 'error', '-xerror', '-i', resolve(source), '-map', '0:v:0',
    '-vf', `scale=${width}:${height}`, '-fps_mode', 'passthrough', '-threads', '1',
    '-frames:v', String(iterations + warmup), '-pix_fmt', 'rgba', '-f', 'rawvideo', raw,
  ]);
  if ((await stat(raw)).size !== (iterations + warmup) * width * height * 4) {
    throw new Error('Video has fewer frames than the requested warmup and measurement');
  }
  const sha256 = async file => {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    return hash.digest('hex');
  };
  return { raw, sourceSha256: await sha256(source), rgbaSha256: await sha256(raw) };
}

async function build() {
  const archive = execFileSync('git', ['archive', baseline, 'src'], { maxBuffer: 64 * 1024 * 1024 });
  execFileSync('tar', ['-x', '-C', path], { input: archive });
  const entry = {};
  for (const [key, root] of Object.entries({ before: path, after: resolve('.') })) {
    entry[key] = resolve(path, key + '.mjs');
    await writeFile(entry[key], [
      'realesrgan-pipeline', 'realesrgan-wgpu-runner', 'realesrgan-native-vulkan-client', '../shared/wgsl/vendor-policy',
    ].map(name => `export * from ${JSON.stringify(resolve(root, 'src/core', name + '.ts'))};`).join('\n'));
  }
  await new Promise((accept, reject) => webpack({
    mode: 'production', entry,
    output: { path, filename: '[name].js', library: 'sr' },
    resolve: { extensions: ['.ts', '.js'] },
    module: { rules: [{ test: /\.ts$/, use: { loader: '@aniwebscale/ts-loader', options: { transpileOnly: true } } }] },
  }, (error, stats) => {
    if (error || stats.hasErrors()) reject(error ?? new Error(stats.toString()));
    else accept();
  }));
}

async function measure({ width, height, iterations, warmup, fp32, endpoint, previewUrl, stream, hashAll, direct, cap }) {
  const errors = [];
  const timings = [];
  const frames = [];
  let current;
  const request = GPUAdapter.prototype.requestDevice;
  GPUAdapter.prototype.requestDevice = async function(options) {
    const features = fp32 ? [] : options.requiredFeatures;
    if (this.info.isFallbackAdapter) throw new Error('Software WebGPU adapter');
    const device = await request.call(this, { requiredFeatures: [...features, 'timestamp-query'] });
    device.onuncapturederror = event => errors.push(event.error.message);
    const count = 2048;
    const querySet = device.createQuerySet({ type: 'timestamp', count });
    const resolveBuffer = device.createBuffer({ size: count * 8, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
    const readBuffer = device.createBuffer({ size: count * 8, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const passes = [];
    timings.push(async () => {
      if (!passes.length) return;
      const encoder = device.createCommandEncoder();
      encoder.resolveQuerySet(querySet, 0, passes.length * 2, resolveBuffer, 0);
      encoder.copyBufferToBuffer(resolveBuffer, 0, readBuffer, 0, passes.length * 16);
      device.queue.submit([encoder.finish()]);
      await readBuffer.mapAsync(GPUMapMode.READ);
      const values = new BigUint64Array(readBuffer.getMappedRange());
      passes.forEach((frame, i) => {
        frame.gpuMs += Number(values[2 * i + 1] - values[2 * i]) / 1e6;
      });
      readBuffer.unmap();
      passes.length = 0;
    });
    const create = device.createCommandEncoder.bind(device);
    device.createCommandEncoder = options => {
      const encoder = create(options);
      const begin = encoder.beginComputePass.bind(encoder);
      encoder.beginComputePass = desc => {
        const index = passes.length * 2;
        if (index >= count) throw new Error('Too many samples for the GPU query set');
        passes.push(current);
        return begin({ ...desc, timestampWrites: {
          querySet, beginningOfPassWriteIndex: index, endOfPassWriteIndex: index + 1,
        } });
      };
      return encoder;
    };
    return device;
  };
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
  if (!adapter || adapter.info.isFallbackAdapter) throw new Error('Hardware WebGPU required');
  const half = !fp32 && adapter.features.has('shader-f16');
  const device = await adapter.requestDevice({ requiredFeatures: half ? ['shader-f16'] : [] });
  let requests = 0;
  let transferred = 0;
  let patches = 0;
  const runner = endpoint
    ? await globalThis.sr.RealEsrganNativeVulkanClient.create({
      resolveEndpoint: async () => endpoint,
      fetchImpl: async (...args) => {
        requests++;
        const response = await fetch(...args);
        transferred += Number(response.headers.get('Content-Length'));
        if (response.headers.has('X-Frame-Patch')) patches++;
        return response;
      },
    })
    : await globalThis.sr.RealEsrganWgslRunner.create({ device, resolveUrl: () => '/weights' });
  if (!runner) throw new Error('Could not initialize Real-ESRGAN');
  if (direct && runner.engine?.transformedPipeline) runner.engine.transformedPipeline = null;
  const winogradAvailable = Boolean(runner.engine?.transformedPipeline);
  const inputTexture = device.createTexture({
    size: [width, height], format: 'rgba8unorm',
    usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC | GPUTextureUsage.TEXTURE_BINDING,
  });
  const Pipeline = globalThis.sr.createRealEsrganPipelineClass({ runner, modelAssets: { dynamicUrl: 'model' } });
  const pipeline = new Pipeline({
    device: globalThis.sr.createAnime4KShaderDevice(device), inputTexture,
    params: cap ? { maxInferenceHeight: cap } : undefined,
    targetDimensions: endpoint ? { width: 1920, height: 1080 } : undefined,
  });
  const output = pipeline.getOutputTexture();
  const bytesPerRow = Math.ceil(output.width / 64) * 256;
  const check = device.createBuffer({
    size: bytesPerRow * output.height, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
  });
  async function digest() {
    const encoder = device.createCommandEncoder();
    encoder.copyTextureToBuffer({ texture: output }, { buffer: check, bytesPerRow }, [output.width, output.height]);
    device.queue.submit([encoder.finish()]);
    await check.mapAsync(GPUMapMode.READ);
    const data = check.getMappedRange();
    const hash = await crypto.subtle.digest('SHA-256', data);
    check.unmap();
    return new Uint8Array(hash).toHex();
  }
  const videoFile = document.querySelector('input[type=file]')?.files[0];
  let pixels;
  const samples = videoFile ? { clip: [] } : endpoint
    ? { pan: [], zoom: [], local: [], edge: [], loop: [] }
    : { pan: [], zoom: [], scattered: [], full: [], repeat: [], held: [], local: [], edge: [] };
  const inference = structuredClone(samples);
  const hostCalls = { pan: 0, zoom: 0, local: 0, edge: 0, loop: 0 };
  const responseBytes = { ...hostCalls };
  const patchCount = { ...hostCalls };
  const compute = structuredClone(samples);
  const hashes = [];
  const slots = pipeline.stagingSlots;
  const release = slots.release.bind(slots);
  let done;
  slots.release = slot => { release(slot); done(); };
  const batchSizes = [];
  async function frame(kind, i, source) {
    const completed = new Promise(resolve => { done = resolve; });
    current = { kind, i, gpuMs: 0 };
    frames.push(current);
    const encoder = device.createCommandEncoder();
    if (source) encoder.copyTextureToTexture({ texture: source }, { texture: inputTexture }, [width, height]);
    pipeline.pass(encoder);
    device.queue.submit([encoder.finish()]);
    pipeline.afterSubmit();
    await completed;
  }
  async function single(kind, i) {
    device.queue.writeTexture({ texture: inputTexture }, pixels, { bytesPerRow: width * 4 }, [width, height]);
    await device.queue.onSubmittedWorkDone();
    const before = requests;
    const received = transferred;
    const partial = patches;
    const start = performance.now();
    await frame(kind, i);
    await device.queue.onSubmittedWorkDone();
    await pipeline.textureCompletion;
    const elapsed = performance.now() - start;
    if (errors.length || pipeline.inferenceErrors) throw new Error(JSON.stringify(errors));
    const stats = pipeline.getPhaseStats();
    if (kind && i >= 0) {
      samples[kind].push(elapsed);
      if (endpoint) {
        if (!stats?.nativePct) throw new Error('Expected native inference');
        inference[kind].push(stats.inferMs);
        hostCalls[kind] += requests - before;
        responseBytes[kind] += transferred - received;
        patchCount[kind] += patches - partial;
      }
    }
    if (hashAll || i === 0 || i === iterations - 1) hashes.push(await digest());
  }
  async function runPreview() {
    const image = await createImageBitmap(await (await fetch(previewUrl)).blob());
    const canvas = new OffscreenCanvas(width + warmup + iterations, height);
    const context = canvas.getContext('2d', { willReadFrequently: true });
    context.drawImage(image, 0, 0, canvas.width, height);
    const zoom = new OffscreenCanvas(width, height).getContext('2d', { willReadFrequently: true });
    for (let i = -warmup; i < iterations; i++) {
      const inset = (i + warmup) * 0.75;
      const vertical = inset * height / width;
      zoom.drawImage(image, -inset, -vertical, width + 2 * inset, height + 2 * vertical);
      pixels = new Uint32Array(zoom.getImageData(0, 0, width, height).data.buffer);
      await single('zoom', i);
    }
    for (let i = -warmup; i < iterations; i++) {
      pixels = new Uint32Array(context.getImageData(i + warmup, 0, width, height).data.buffer);
      await single('pan', i);
    }
    if (endpoint) {
      for (let i = -warmup; i < iterations; i++) {
        const color = 0xff00cc22 + ((i + warmup + 1) * 0x30001);
        for (let y = 0; y < 16; y++) {
          const offset = ((height >> 1) + y) * width + (width >> 1);
          pixels.fill(color, offset, offset + 32);
        }
        await single('local', i);
        pixels[0] = color;
        await single('edge', i);
      }
      for (let i = -warmup; i < iterations; i++) {
        const offset = (i + warmup) % 3;
        pixels = new Uint32Array(context.getImageData(offset, 0, width, height).data.buffer);
        await single('loop', i);
        if (!hashAll && (i === 1 || i === 2)) hashes.push(await digest());
      }
    } else {
      for (let i = -warmup; i < iterations; i++) {
        pixels = new Uint32Array(context.getImageData(i + warmup, 0, width, height).data.buffer);
        await single('full', i);
        await single('repeat', i);
        await single('held', i);
        for (let y = 0; y < 16; y++) {
          const offset = ((height >> 1) + y) * width + (width >> 1);
          pixels.fill(0xff22ee88, offset, offset + 32);
        }
        await single('local', i);
        pixels[0] ^= 0x00ffff;
        await single('edge', i);
      }
      for (let i = -warmup; i < iterations; i++) {
        const color = 0xff1dcc22 + (i + warmup) * 0x30001;
        for (const x of [0, width - 16]) {
          for (const y of [0, height - 16]) {
            for (let row = y; row < y + 16; row++) pixels.fill(color, row * width + x, row * width + x + 16);
          }
        }
        await single('scattered', i);
      }
      const checkMotion = async (dx, dy, changes = []) => {
        const last = pixels;
        pixels = new Uint32Array(width * height).fill(0xff737373);
        for (let y = Math.max(0, -dy); y < height - Math.max(0, dy); y++) {
          const start = (y + dy) * width + Math.max(dx, 0);
          pixels.set(last.subarray(start, start + width - Math.abs(dx)), y * width + Math.max(-dx, 0));
        }
        for (const [x, y] of changes) pixels[y * width + x] ^= 0x000100;
        await single(null, 0);
      };
      await checkMotion(-3, 0);
      await checkMotion(0, 2);
      await checkMotion(0, -16);
      await checkMotion(1, 0, [[width >> 1, height >> 1]]);
      if (width >= 96 && height >= 96) {
        const probe = n => 16 + Math.floor(7 * (n - 32) / 16);
        await checkMotion(0, -7, [[7, 19], [probe(width), probe(height)], [width - 17, height - 29]]);
        await checkMotion(-5, 0, [[21, 42], [width - 22, height - 39]]);
      }
      if (height >= 96) {
        pixels.fill(0xff000000, 0, width * 12);
        pixels.fill(0xff000000, width * (height - 12));
        for (let i = 0; i < 61; i++) await single(null, -1);
        if (!hashAll) hashes.push(await digest());
        const letterboxed = pixels.slice();
        pixels.copyWithin(12 * width, 13 * width, (height - 12) * width);
        pixels.fill(0xff000000, (height - 13) * width);
        await single(null, 0);
        pixels = letterboxed;
        await single(null, 0);
        pixels[width * 12] ^= 0xff00ff;
        await single(null, 0);
        pixels[width * 12 + 1] ^= 0x0040ff;
        pixels[width * (height - 12) - 1] ^= 0xff4000;
        await single(null, 0);
        pixels[width * 4 + 1] = 0xffffffff;
        await single(null, 0);
      }
    }
  }
  if (stream) {
    const bytes = width * height * 4;
    const sources = Array.from({ length: 8 }, () => device.createTexture({
      size: [width, height], format: 'rgba8unorm', usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC,
    }));
    for (let first = -warmup; first < iterations;) {
      const count = first < 0 ? warmup : first === 0 ? 1 : Math.min(sources.length, iterations - first);
      const offset = (first + warmup) * bytes;
      const data = await videoFile.slice(offset, offset + bytes * count).arrayBuffer();
      for (let i = 0; i < count; i++) {
        device.queue.writeTexture({ texture: sources[i] }, new Uint8Array(data, i * bytes, bytes),
          { bytesPerRow: width * 4 }, [width, height]);
      }
      await device.queue.onSubmittedWorkDone();
      const start = performance.now();
      for (let i = 0; i < count; i++) await frame('clip', first + i, sources[i]);
      await device.queue.onSubmittedWorkDone();
      await pipeline.textureCompletion;
      const elapsed = performance.now() - start;
      if (errors.length || pipeline.inferenceErrors) throw new Error('Stream inference failed ' + JSON.stringify(errors));
      if (first >= 0) {
        samples.clip.push(elapsed);
        batchSizes.push(count);
        if (first === 0 || first + count === iterations) hashes.push(await digest());
      }
      first += count;
      if (first % 128 === 1) {
        await Promise.all(timings.map(read => read()));
        console.log('Stream frames processed', first, 'of', iterations);
      }
    }
    for (const source of sources) source.destroy();
  } else if (videoFile) {
    const frameBytes = width * height * 4;
    const total = iterations + warmup;
    const batch = 16;
    for (let start = 0; start < total; start += batch) {
      const end = Math.min(start + batch, total);
      const data = await videoFile.slice(start * frameBytes, end * frameBytes).arrayBuffer();
      for (let i = start; i < end; i++) {
        pixels = new Uint32Array(data, (i - start) * frameBytes, width * height);
        await single('clip', i - warmup);
      }
      if (end % 256 === 0) {
        await Promise.all(timings.map(read => read()));
        console.log('Video frames processed', end, 'of', total);
      }
    }
  } else {
    await runPreview();
  }
  await Promise.all(timings.map(read => read()));
  if (errors.length) throw new Error(JSON.stringify(errors));
  for (const { kind, i, gpuMs } of frames) {
    if (!endpoint && kind && kind !== 'held' && kind !== 'clip' && gpuMs <= 0) throw new Error('Missing GPU timestamps');
    if (kind && i >= 0) compute[kind].push(gpuMs);
  }
  if (pipeline.getSkippedFrames()) throw new Error('Unexpected dropped frame');
  const bufferHashes = {};
  if (hashAll && !endpoint && !videoFile) {
    for (const [w, rows] of [[1, 1], [3, 5], [37, 21], [191, 109]]) {
      const h = half ? rows + 1 : rows;
      const count = w * h;
      const rgba = Uint8Array.from({ length: count * 4 }, (_, i) => (i * 53 + (i >> 5)) & 255);
      const planar = Float32Array.from({ length: count * 3 }, (_, i) =>
        rgba[(i % count) * 4 + Math.floor(i / count)] / 255);
      const packed = await runner.runFrameRgbaInput('model', null, w, h, rgba);
      const channels = await runner.runFrame('model', null, w, h, planar);
      for (const [format, result] of Object.entries({ packed, channels })) {
        if (result.width !== 4 * w || result.height !== 4 * h || result.data.length !== count * 64) {
          throw new Error('Unexpected WebGPU buffer dimensions');
        }
        const digest = await crypto.subtle.digest('SHA-256', result.data);
        bufferHashes[`${w}x${h}-${format}`] = new Uint8Array(digest).toHex();
      }
    }
    if (errors.length) throw new Error(JSON.stringify(errors));
  }
  pipeline.destroy();
  device.destroy();
  return {
    adapter: [adapter.info.vendor, adapter.info.architecture].join(' '),
    output: [output.width, output.height], half, samples, hashes, winogradAvailable,
    ...(stream ? { batchSizes } : {}),
    ...(endpoint ? { inference, hostCalls, responseBytes, patchCount } : { compute, bufferHashes }),
  };
}

try {
  const decoded = video ? await decodeVideo(video) : null;
  await build();
  const browser = await chromium.launch({
    channel: 'chromium',
    args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--enable-features=Vulkan', '--use-angle=vulkan', '--use-vulkan=native'],
  });
  let host;
  try {
    const report = { baseline, width, height, iterations, warmup, direct, fp32, native, stream, hashAll, cap, browser: browser.version() };
    report.sourceSha256 = decoded?.sourceSha256 ?? createHash('sha256').update(preview).digest('hex');
    if (decoded) report.rgbaSha256 = decoded.rgbaSha256;
    if (!native) report.weightsSha256 = createHash('sha256').update(weights).digest('hex');
    const page = await browser.newPage();
    page.on('console', message => console.log(message.text()));
    const previewUrl = 'data:image/webp;base64,' + preview.toString('base64');
    if (!native) await page.route('http://localhost/weights', route => route.fulfill({ body: weights }));
    for (const variant of ['before', 'after']) {
      if (native) host = await startHost(variant === 'before' ? baselineHost : undefined);
      const origin = host ? `http://127.0.0.1:${host.endpoint.port}` : 'http://localhost';
      await page.route(origin + '/', route => route.fulfill({
        contentType: 'text/html', body: '<!doctype html><link rel="icon" href="data:,">', headers: {
          'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp',
        },
      }), { times: 1 });
      await page.goto(origin);
      if (native) await page.unrouteAll();
      if (decoded) {
        console.log('Video benchmark', variant);
        await page.evaluate(() => {
          const input = document.createElement('input');
          input.type = 'file';
          document.body.append(input);
        });
        await page.locator('input[type=file]').setInputFiles(decoded.raw);
      }
      await page.addScriptTag({ path: resolve(path, variant + '.js') });
      report[variant] = await page.evaluate(measure, { width, height, iterations, warmup, fp32, previewUrl, stream, hashAll, direct, cap, endpoint: host?.endpoint });
      if (host) {
        report[variant].hostSha256 = host.sha256;
        await host.close();
        host = undefined;
      }
    }
    const median = values => {
      const sorted = values.toSorted((a, b) => a - b);
      return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2;
    };
    report.results = {};
    for (const kind of Object.keys(report.before.samples)) {
      const latency = run => median(run.samples[kind].map((ms, i) => stream ? ms / run.batchSizes[i] : ms));
      const before = latency(report.before);
      const after = latency(report.after);
      if (native) {
        const inferBefore = median(report.before.inference[kind]);
        const inferAfter = median(report.after.inference[kind]);
        report.results[kind] = { before, after, speedup: before / after, inferBefore, inferAfter, inferSpeedup: inferBefore / inferAfter };
        continue;
      }
      const gpuBefore = median(report.before.compute[kind]);
      const gpuAfter = median(report.after.compute[kind]);
      report.results[kind] = { before, after, speedup: before / after, gpuBefore, gpuAfter, gpuSpeedup: gpuBefore ? gpuBefore / gpuAfter : null };
    }
    if (decoded) {
      const total = samples => samples.clip.reduce((sum, value) => sum + value, 0);
      const before = total(report.before.samples);
      const after = total(report.after.samples);
      report.clip = { frames: iterations, before, after, speedup: before / after };
    } else if (!native) {
      const sequence = ['full', 'repeat', 'held', 'local', 'edge'];
      const total = samples => sequence.flatMap(kind => samples[kind]).reduce((sum, value) => sum + value, 0);
      const before = total(report.before.samples);
      const after = total(report.after.samples);
      report.mixed = { sequence, frames: iterations * sequence.length, before, after, speedup: before / after };
    }
    report.equal = report.before.hashes.length > 0 && report.before.hashes.length === report.after.hashes.length
      && report.before.hashes.every((hash, i) => hash === report.after.hashes[i])
      && JSON.stringify(report.before.bufferHashes) === JSON.stringify(report.after.bufferHashes);
    if (report.before.adapter !== report.after.adapter || report.before.half !== report.after.half) {
      throw new Error('Inconsistent execution devices');
    }
    if (decoded && [report.before, report.after].some(run =>
      (stream ? run.batchSizes.reduce((a, b) => a + b, 0) !== iterations || run.compute.clip.length !== iterations
        : run.samples.clip.length !== iterations) || run.hashes.length !== (hashAll ? iterations + warmup : Math.min(iterations, 2)))) {
      throw new Error('Incomplete video measurement');
    }
    console.table(report.results);
    if (decoded) console.log('Clip totals (ms)', report.clip);
    console.log('Hashes equal:', report.equal, 'Pairs:', report.before.hashes.length);
    await mkdir('artifacts', { recursive: true });
    const suffix = native ? '-native' : fp32 ? '-fp32' : report.after.winogradAvailable ? '-winograd' : direct ? '-direct' : '';
    const output = `artifacts/realesrgan-${decoded ? 'clip' : 'ab'}-${width}x${height}${suffix}${stream ? '-stream' : ''}${hashAll ? '-hash-all' : ''}${cap ? `-cap${cap}` : ''}.json`;
    await writeFile(output, JSON.stringify(report, null, 2) + '\n');
    if (!report.equal) process.exitCode = 1;
  } finally {
    await browser.close();
    await host?.close();
  }
} finally {
  await rm(path, { recursive: true, force: true });
}
