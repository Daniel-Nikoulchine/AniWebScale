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

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end('<!doctype html><title>probe</title>probe');
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;

const profile = await mkdtemp(path.join(os.tmpdir(), 'probe-profile-'));
const started = Date.now();
try {
  const context = await withTimeout(chromium.launchPersistentContext(profile, {
    executablePath: exe,
    channel: 'chromium',
    headless: true,
    locale: 'en-US',
    viewport: { width: 1280, height: 900 },
    args: [
      `--disable-extensions-except=${extensionPath}`,
      `--load-extension=${extensionPath}`,
      '--lang=en-US',
      '--autoplay-policy=no-user-gesture-required',
      '--enable-unsafe-webgpu',
      '--ignore-gpu-blocklist',
    ],
  }), 30_000, 'headless-exact');
  console.log(`[probe] headless-exact: launch OK in ${Date.now() - started}ms`);
  const swStarted = Date.now();
  try {
    const worker = await withTimeout(context.waitForEvent('serviceworker', { timeout: 15_000 }), 16_000, 'serviceworker');
    console.log(`[probe] headless-exact: service worker OK in ${Date.now() - swStarted}ms url=${worker.url()}`);
  } catch (error) {
    console.log(`[probe] headless-exact: service worker FAILED: ${String(error).split('\n')[0]} workers=${context.serviceWorkers().length}`);
  }
  const page = await context.newPage();
  await page.goto(`http://127.0.0.1:${port}/`);
  const info = await withTimeout(page.evaluate(async () => {
    const gpu = !navigator.gpu ? 'no navigator.gpu' : await (async () => {
      const adapter = await navigator.gpu.requestAdapter();
      if (!adapter) return 'adapter null';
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
      return `settled vendor=${adapter.info?.vendor} architecture=${adapter.info?.architecture}`;
    })();
    return `gpu=${gpu} fullscreenEnabled=${document.fullscreenEnabled} secureContext=${window.isSecureContext}`;
  }).catch(error => `probe failed: ${String(error).split('\n')[0]}`), 25_000, 'headless page probe');
  console.log(`[probe] headless-exact: ${info}`);
  await context.close();
} catch (error) {
  console.log(`[probe] headless-exact: FAILED after ${Date.now() - started}ms: ${String(error).split('\n')[0]}`);
}

server.close();
process.exit(0);
