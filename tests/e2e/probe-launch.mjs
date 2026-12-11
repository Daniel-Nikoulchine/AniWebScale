import { existsSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';

const exe = chromium.executablePath();
const extensionPath = path.join(process.cwd(), 'dist-chrome');
console.log(`[probe] executable exists=${existsSync(exe)} manifest=${existsSync(path.join(extensionPath, 'manifest.json'))}`);

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)),
  ]);
}

async function tryLaunch(label, options) {
  const profile = await mkdtemp(path.join(os.tmpdir(), 'probe-profile-'));
  const started = Date.now();
  try {
    const context = await withTimeout(chromium.launchPersistentContext(profile, options), 20_000, label);
    console.log(`[probe] ${label}: launch OK in ${Date.now() - started}ms`);
    return context;
  } catch (error) {
    console.log(`[probe] ${label}: FAILED after ${Date.now() - started}ms: ${String(error).split('\n')[0]}`);
    return null;
  }
}

const extArgs = [
  `--disable-extensions-except=${extensionPath}`,
  `--load-extension=${extensionPath}`,
  '--lang=en-US',
  '--autoplay-policy=no-user-gesture-required',
];
const gpuArgs = ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist'];

for (let attempt = 1; attempt <= 3; attempt += 1) {
  const ctx = await tryLaunch(`headed-exact-${attempt}`, {
    executablePath: exe,
    channel: 'chromium',
    headless: false,
    args: [...extArgs, ...gpuArgs],
  });
  if (ctx) await ctx.close().catch(() => {});
}

const extOnly = await tryLaunch('headed-ext-only', {
  executablePath: exe,
  channel: 'chromium',
  headless: false,
  args: extArgs,
});
if (extOnly) await extOnly.close().catch(() => {});

const gpuOnly = await tryLaunch('headed-gpu-only', {
  executablePath: exe,
  channel: 'chromium',
  headless: false,
  args: gpuArgs,
});
if (gpuOnly) await gpuOnly.close().catch(() => {});

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end('<!doctype html><title>probe</title>probe');
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;

const headlessCtx = await tryLaunch('headless-localhost', {
  executablePath: exe,
  channel: 'chromium',
  headless: true,
  args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist'],
});
if (headlessCtx) {
  try {
    const page = await headlessCtx.newPage();
    await page.goto(`http://127.0.0.1:${port}/`);
    const settle = await withTimeout(page.evaluate(async () => {
      if (!navigator.gpu) return 'no navigator.gpu';
      const adapter = await navigator.gpu.requestAdapter();
      if (!adapter) return 'adapter null';
      const info = adapter.info ?? {};
      const device = await adapter.requestDevice();
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginComputePass();
      pass.setPipeline(await device.createComputePipelineAsync({
        layout: 'auto',
        compute: { module: device.createShaderModule({ code: '@compute @workgroup_size(1) fn main() {}' }) },
      }));
      pass.dispatchWorkgroups(1);
      pass.end();
      device.queue.submit([encoder.finish()]);
      await device.queue.onSubmittedWorkDone();
      return `settled vendor=${info.vendor} architecture=${info.architecture} description=${info.description}`;
    }).catch(error => `compute failed: ${String(error).split('\n')[0]}`), 20_000, 'headless compute probe');
    console.log(`[probe] headless-localhost: ${settle}`);
  } catch (error) {
    console.log(`[probe] headless-localhost: probe FAILED: ${String(error).split('\n')[0]}`);
  }
  await headlessCtx.close().catch(() => {});
}

server.close();
process.exit(0);
