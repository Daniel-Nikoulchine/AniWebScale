import webpack from 'webpack';
import { chromium } from '@playwright/test';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
const width = Number(process.env.REALESRGAN_WIDTH ?? 640);
const height = Number(process.env.REALESRGAN_HEIGHT ?? 480);
const patches = process.argv.includes('--patches');
if (patches && (width < 400 || height < 400 || (width + 2 + width % 2) * (height + 2 + height % 2) > 1_048_576)) {
  throw Error('Patch comparisons require at least 400x400 and a padded plane within the GPU budget');
}
if (![width, height].every(n => Number.isSafeInteger(n) && n > 0) || width * height < 12000) {
  throw Error('Invalid Winograd dimensions');
}
const path = fs.mkdtempSync(resolve(tmpdir(), 'realesrgan-check-'));
try {
  await new Promise((ok, fail) =>
    webpack({
      mode: 'production',
      entry: resolve('src/core/realesrgan-wgpu-engine.ts'),
      output: { path, filename: 'full.js', library: 'sr' },
      resolve: { extensions: ['.ts', '.js'] },
      module: { rules: [{ test: /\.ts$/, use: { loader: '@aniwebscale/ts-loader', options: { transpileOnly: true } } }] },
    }, (e, s) => e || s.hasErrors() ? fail(e ?? s.toString()) : ok())
  );
  const browser = await chromium.launch({
    channel: 'chromium',
    args: [
      '--enable-unsafe-webgpu',
      '--ignore-gpu-blocklist',
      '--enable-features=Vulkan',
      '--use-angle=vulkan',
      '--use-vulkan=native',
    ],
  });
  try {
    const page = await browser.newPage();
    page.on('console', (m) => console.error(m.text()));
    await page.route(
      'http://localhost/',
      (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><input type=file>' }),
    );
    await page.goto('http://localhost/');
    await page.addScriptTag({ path: path + '/full.js' });
    const weights = fs.readFileSync('models/realesrgan/realesrgan-wgsl-weights.bin');
    const adapter = await page.evaluate(async ({ encoded, width, height, patches }) => {
      const a = await navigator.gpu.requestAdapter();
      if (a.info.isFallbackAdapter) throw Error('software adapter');
      const d = await a.requestDevice({ requiredFeatures: ['shader-f16'] });
      const errors = [];
      d.onuncapturederror = (e) => errors.push(e.error.message);
      const engines = [];
      for (const flag of [false, true]) {
        const engine = await globalThis.sr.RealEsrganWgpuEngine.create(d, Uint8Array.fromBase64(encoded).buffer);
        if (!engine) throw Error('engine unavailable');
        if (!engine.transformedPipeline?.[width % 2 || height % 2 ? 'partial' : 'full']) {
          throw Error('no Winograd ' + JSON.stringify([d.adapterInfo?.architecture, errors]));
        }
        if (!flag && !patches) engine.transformedPipeline = null;
        engines.push(engine);
      }
      const bytes = width * height * 4;
      const pixels = d.createBuffer({ size: bytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.STORAGE });
      const out = engines.map(() =>
        d.createTexture({
          size: [width * 4, height * 4],
          format: 'rgba8unorm',
          usage: GPUTextureUsage.COPY_SRC | GPUTextureUsage.STORAGE_BINDING |
            GPUTextureUsage.RENDER_ATTACHMENT,
        })
      );
      const bytesPerRow = Math.ceil(width / 16) * 256;
      const stride = bytesPerRow * height * 4;
      const read = d.createBuffer({
        size: stride * 2,
        usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
      });
      const rect = { x: 0, y: 0, width, height };
      const history = patches ? new Uint8Array(bytes) : null;

      globalThis.run = async ({ image, index, verify }) => {
        let changed = rect;
        if (history) {
          if (index >= 0 && index % 8 !== 0) {
            const w = 256 + index % 2;
            const h = 256 + index % 3;
            const x = [0, width - w, 71, (index * 37) % (width - w)][index % 4];
            const y = [height - h, 0, 69, (index * 53) % (height - h)][index % 4];
            changed = { x, y, width: w, height: h };
          }
          for (let row = changed.y; row < changed.y + changed.height; row++) {
            const start = (row * width + changed.x) * 4;
            history.set(image.subarray(start, start + changed.width * 4), start);
          }
        }
        d.queue.writeBuffer(pixels, 0, history ?? image);
        await d.queue.onSubmittedWorkDone();
        const ms = [];
        for (const i of index % 2 ? [1, 0] : [0, 1]) {
          const start = performance.now();
          await engines[i].runTexture(pixels, out[i], rect, i === 0 ? rect : changed);
          ms[i] = performance.now() - start;
        }
        if (errors.length) throw Error(errors.join(' '));
        if (!verify) return { ms };
        const e = d.createCommandEncoder();
        out.forEach((texture, i) =>
          e.copyTextureToBuffer({ texture }, { buffer: read, offset: stride * i, bytesPerRow }, [
            width * 4,
            height * 4,
          ])
        );
        d.queue.submit([e.finish()]);
        await read.mapAsync(GPUMapMode.READ);
        const mapped = new Uint8Array(read.getMappedRange());
        const data = bytesPerRow === width * 16 ? mapped : new Uint8Array(bytes * 32);
        if (data !== mapped) {
          for (let row = 0; row < height * 8; row++) {
            const offset = row * bytesPerRow;
            data.set(mapped.subarray(offset, offset + width * 16), row * width * 16);
          }
        }
        const histogram = Array(256).fill(0);
        let sum = 0;
        for (let i = 0; i < bytes * 16; i += 4) {
          for (let c = 0; c < 3; c++) {
            const v = data[i + c];
            histogram[Math.abs(v - data[bytes * 16 + i + c])]++;
            sum += v;
          }
          if (data[i + 3] !== 255 || data[bytes * 16 + i + 3] !== 255) throw Error('invalid alpha');
        }
        const hashes = await Promise.all(
          [0, 1].map(async (i) =>
            new Uint8Array(
              await crypto.subtle.digest('SHA-256', data.subarray(i * bytes * 16, (i + 1) * bytes * 16)),
            ).toHex()
          ),
        );
        read.unmap();
        if (!sum || errors.length) throw Error('invalid output ' + errors);
        if (patches && hashes[0] !== hashes[1]) throw Error('Patch differs from full Winograd at sample ' + index);
        return { ms, hashes, histogram: histogram.slice(0, histogram.findLastIndex((n) => n > 0) + 1), sum };
      };
      return [a.info.vendor, a.info.architecture];
    }, { encoded: weights.toString('base64'), width, height, patches });
    const raw = resolve(path, 'clip.rgba');
    const verify = process.argv.includes('--verify');
    const sparse = !verify || process.argv.includes('--sample');
    const sample = (sparse ? "select='eq(mod(n,29),5)'," : '') + `scale=${width}:${height}`;
    execFileSync('ffmpeg', [
      '-nostdin',
      '-loglevel',
      'error',
      '-xerror',
      '-i',
      process.env.REALESRGAN_CLIP,
      '-map',
      '0:v:0',
      '-vf',
      sample,
      '-fps_mode',
      'passthrough',
      '-threads',
      '1',
      '-pix_fmt',
      'rgba',
      '-f',
      'rawvideo',
      raw,
    ]);
    const len = width * height * 4;
    const count = fs.statSync(raw).size / len;
    if (!Number.isInteger(count) || !count) throw Error('invalid input');
    const digest = createHash('sha256');
    for await (const chunk of fs.createReadStream(raw)) digest.update(chunk);
    console.log(
      JSON.stringify({
        adapter, width, height, sparse,
        ...(patches ? { patches } : {}),
        version: browser.version(),
        count,
        weights: createHash('sha256').update(weights).digest('hex'),
        frames: digest.digest('hex'),
      }),
    );
    await page.locator('input').setInputFiles(raw);
    for (let start = 0; start < count; start += 60) {
      const rows = await page.evaluate(async ({ verify, sparse, start, count, len }) => {
        const file = document.querySelector('input').files[0];
        const frames = await file.slice(start * len, (start + count) * len).arrayBuffer();
        const rows = [];
        for (let index = start === 0 ? -10 : 0; index < count * (verify ? 1 : 3); index++) {
          const i = Math.max(0, index) % count;
          const result = await globalThis.run({
            index,
            image: new Uint8Array(frames, i * len, len),
            verify: verify && index >= 0,
          });
          if (index >= 0) rows.push({ frame: sparse ? 5 + 29 * (start + i) : start + i, ...result });
        }
        return rows;
      }, { verify, sparse, start, count: Math.min(60, count - start), len });
      for (const row of rows) console.log(JSON.stringify(row));
    }
  } finally {
    await browser.close();
  }
} finally {
  fs.rmSync(path, { recursive: true, force: true });
}
