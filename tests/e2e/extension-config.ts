import { defineConfig } from '@playwright/test';

export function extensionConfig(browser: 'chrome' | 'firefox') {
  const firefox = browser === 'firefox';
  return defineConfig({
    testDir: '.',
    testMatch: `${browser}-extension.spec.ts`,
    fullyParallel: false,
    workers: 1,
    timeout: firefox ? 240_000 : 45_000,
    expect: { timeout: 12_000 },
    outputDir: firefox ? '../../.tmp/playwright-firefox-results' : '../../.tmp/playwright-results',
    reporter: [['line']],
    use: {
      baseURL: 'http://127.0.0.1:4173',
      trace: 'retain-on-failure',
      screenshot: 'only-on-failure',
    },
    webServer: {
      command: 'node server.mjs',
      url: 'http://127.0.0.1:4173/__health',
      reuseExistingServer: false,
      timeout: 15_000,
    },
  });
}
