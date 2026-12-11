import { existsSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';

const exe = process.env.E2E_CHROMIUM_BINARY || chromium.executablePath();
console.log(`[probe] executable: ${exe} exists=${existsSync(exe)}`);
console.log(`[probe] dist-chrome manifest exists=${existsSync(path.join(process.cwd(), 'dist-chrome', 'manifest.json'))}`);

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)),
  ]);
}

for (const headless of [false, true]) {
  const label = headless ? 'headless' : 'headed';
  const profile = await mkdtemp(path.join(os.tmpdir(), 'probe-profile-'));
  const started = Date.now();
  try {
    const context = await withTimeout(chromium.launchPersistentContext(profile, {
      executablePath: exe,
      channel: process.env.E2E_CHROMIUM_BINARY ? undefined : 'chromium',
      headless,
      args: [
        `--disable-extensions-except=${path.join(process.cwd(), 'dist-chrome')}`,
        `--load-extension=${path.join(process.cwd(), 'dist-chrome')}`,
        '--enable-unsafe-webgpu',
        '--ignore-gpu-blocklist',
      ],
    }), 30_000, label);
    console.log(`[probe] ${label}: launch OK in ${Date.now() - started}ms`);
    const page = await context.newPage();
    const gpuInfo = await withTimeout(page.evaluate(async () => {
      if (!navigator.gpu) return 'no navigator.gpu';
      const adapter = await navigator.gpu.requestAdapter();
      return adapter ? 'adapter ok' : 'adapter null';
    }), 15_000, `${label} webgpu probe`);
    console.log(`[probe] ${label}: webgpu ${gpuInfo}`);
    await context.close();
  } catch (error) {
    console.log(`[probe] ${label}: FAILED after ${Date.now() - started}ms: ${String(error).split('\n')[0]}`);
  }
}
process.exit(0);
