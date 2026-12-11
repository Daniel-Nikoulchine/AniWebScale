import { existsSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';

const exe = chromium.executablePath();
const extensionPath = path.join(process.cwd(), 'dist-chrome');
const extensionId = 'dlomjcbmgkfaebhplgoihbjfclaagike';
console.log(`[probe] executable exists=${existsSync(exe)} manifest=${existsSync(path.join(extensionPath, 'manifest.json'))}`);

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)),
  ]);
}

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end('<!doctype html><title>probe</title><video id="v" muted></video>');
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
  console.log(`[probe] headless-exact: launch OK in ${Date.now() - started}ms workers=${context.serviceWorkers().length}`);

  const optionsPage = await context.newPage();
  await optionsPage.goto(`chrome-extension://${extensionId}/options.html`);
  await optionsPage.waitForTimeout(3_000);
  console.log(`[probe] headless-exact: after options page workers=${context.serviceWorkers().map(w => w.url()).join(',') || '(none)'}`);
  await optionsPage.close();

  const page = await context.newPage();
  await page.goto(`http://127.0.0.1:${port}/`);
  try {
    await page.waitForSelector('[data-anime4k-overlay-host]', { state: 'attached', timeout: 15_000 });
    console.log('[probe] headless-exact: overlay injected');
  } catch {
    console.log(`[probe] headless-exact: overlay NOT injected workers=${context.serviceWorkers().map(w => w.url()).join(',') || '(none)'}`);
  }
  await context.close();
} catch (error) {
  console.log(`[probe] headless-exact: FAILED after ${Date.now() - started}ms: ${String(error).split('\n')[0]}`);
}

server.close();
process.exit(0);
