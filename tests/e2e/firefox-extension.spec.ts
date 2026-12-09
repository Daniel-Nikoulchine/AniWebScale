import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { firefox, expect, test as base, type BrowserContext, type Page } from '@playwright/test';

const ADDON_ID = 'aniwebscale@korrespont.com';
const OVERLAY_SELECTOR = '[data-anime4k-overlay-host]';
const workspace = path.resolve(__dirname, '../..');
const extensionPath = path.join(workspace, 'dist-firefox');

type RdpPacket = {
  from?: string;
  error?: string;
  message?: string;
  addonsActor?: string;
  addon?: { id?: string };
  [key: string]: unknown;
};

type PendingRequest = {
  resolve: (packet: RdpPacket) => void;
  reject: (error: Error) => void;
};

function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close();
        reject(new Error('Could not allocate a TCP port for the Firefox debugger server.'));
        return;
      }
      const port = address.port;
      server.close(error => (error ? reject(error) : resolve(port)));
    });
  });
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

class RdpClient {
  private socket: net.Socket | undefined;
  private buffer = Buffer.alloc(0);
  private pending = new Map<string, PendingRequest>();
  private greeting: RdpPacket | undefined;
  private greetingWaiters: PendingRequest[] = [];
  private closedError: Error | undefined;

  static async connect(port: number, timeoutMs: number): Promise<RdpClient> {
    const client = new RdpClient();
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      try {
        await client.connectSocket(port, Math.max(0, deadline - Date.now()));
        return client;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ECONNREFUSED' || Date.now() >= deadline) throw error;
        await delay(250);
      }
    }
  }

  disconnect(): void {
    this.socket?.destroy();
    this.socket = undefined;
    this.failAll(new Error('Firefox debugger connection closed.'));
  }

  async request(to: string, type: string, extra: Record<string, unknown> = {}): Promise<RdpPacket> {
    if (!this.socket) throw new Error('Firefox debugger connection is not open.');
    return new Promise<RdpPacket>((resolve, reject) => {
      this.pending.set(to, { resolve, reject });
      const payload = JSON.stringify({ to, type, ...extra });
      this.socket!.write(`${Buffer.byteLength(payload)}:${payload}`);
    });
  }

  async installTemporaryAddon(addonPath: string): Promise<RdpPacket> {
    let response = await this.request('root', 'getRoot');
    let addonsActor = response.addonsActor;
    if (!addonsActor) {
      response = await this.request('root', 'listTabs');
      addonsActor = response.addonsActor;
    }
    if (!addonsActor) {
      throw new Error('This Firefox version does not provide an add-ons actor for temporary installation.');
    }
    const install = await this.request(addonsActor, 'installTemporaryAddon', {
      addonPath,
      openDevTools: false,
    });
    if (install.error) {
      throw new Error(`installTemporaryAddon failed: ${install.error}: ${install.message || ''}`);
    }
    if (install.addon?.id !== ADDON_ID) {
      throw new Error(`installTemporaryAddon returned unexpected add-on id: ${install.addon?.id || '(none)'}`);
    }
    return install;
  }

  private connectSocket(port: number, timeoutMs: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection({ port, host: '127.0.0.1' });
      this.socket = socket;
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error('Timed out waiting for the Firefox debugger server greeting.'));
      }, timeoutMs);
      socket.once('error', error => {
        clearTimeout(timer);
        reject(error);
      });
      socket.on('data', (data: Buffer) => this.onData(data));
      socket.on('close', () => {
        if (this.socket === socket) this.socket = undefined;
        this.failAll(this.closedError || new Error('Firefox debugger connection closed.'));
      });
      const greetingWaiter: PendingRequest = {
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: error => {
          clearTimeout(timer);
          reject(error);
        },
      };
      if (this.greeting) greetingWaiter.resolve(this.greeting);
      else this.greetingWaiters.push(greetingWaiter);
    });
  }

  private failAll(error: Error): void {
    this.closedError = error;
    for (const waiter of this.greetingWaiters.splice(0)) waiter.reject(error);
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }

  private onData(data: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, data]);
    for (;;) {
      const separator = this.buffer.indexOf(':');
      if (separator < 0) return;
      const length = Number(this.buffer.subarray(0, separator).toString());
      if (!Number.isInteger(length) || length < 0) {
        this.failAll(new Error('Malformed packet from the Firefox debugger server.'));
        this.socket?.destroy();
        return;
      }
      if (this.buffer.length - separator - 1 < length) return;
      const body = this.buffer.subarray(separator + 1, separator + 1 + length).toString();
      this.buffer = this.buffer.subarray(separator + 1 + length);
      let packet: RdpPacket;
      try {
        packet = JSON.parse(body) as RdpPacket;
      } catch {
        this.failAll(new Error('Malformed JSON from the Firefox debugger server.'));
        this.socket?.destroy();
        return;
      }
      this.onPacket(packet);
    }
  }

  private onPacket(packet: RdpPacket): void {
    if (!this.greeting) {
      this.greeting = packet;
      for (const waiter of this.greetingWaiters.splice(0)) waiter.resolve(packet);
      return;
    }
    const actor = packet.from;
    if (!actor) return;
    const pending = this.pending.get(actor);
    if (!pending) return;
    this.pending.delete(actor);
    pending.resolve(packet);
  }
}

async function closeExtensionPages(context: BrowserContext): Promise<number> {
  const extensionPages = context.pages().filter(page => page.url().startsWith('moz-extension://'));
  for (const page of extensionPages) {
    await page.close().catch(() => undefined);
  }
  return extensionPages.length;
}

type TestFixtures = {
  extensionPage: Page;
};
type WorkerFixtures = {
  extensionContext: BrowserContext;
};

const test = base.extend<TestFixtures, WorkerFixtures>({
  extensionContext: [async ({}, use) => {
    if (!existsSync(path.join(extensionPath, 'manifest.json'))) {
      throw new Error('dist-firefox is missing. Run npm run build:firefox before the E2E tests.');
    }
    const browserExecutable = process.env.FIREFOX_BINARY || firefox.executablePath();
    if (!existsSync(browserExecutable)) {
      throw new Error(
        `Firefox is missing at ${browserExecutable}. Run npm run test:e2e:install `
        + 'or set FIREFOX_BINARY to a Firefox build.',
      );
    }
    const profileRoot = path.join(workspace, '.tmp', 'e2e-profiles');
    await mkdir(profileRoot, { recursive: true });
    const profile = await mkdtemp(path.join(profileRoot, 'firefox-'));
    if (!path.resolve(profile).startsWith(`${profileRoot}${path.sep}`)) {
      throw new Error(`Refusing to use unexpected E2E profile path: ${profile}`);
    }
    const debuggerPort = await findFreePort();
    const context = await firefox.launchPersistentContext(profile, {
      executablePath: browserExecutable,
      headless: process.env.E2E_FIREFOX_HEADLESS !== '0',
      locale: 'en-US',
      viewport: { width: 1280, height: 900 },
      args: [`--start-debugger-server=${debuggerPort}`],
      firefoxUserPrefs: {
        'media.autoplay.default': 0,
        'media.autoplay.blocking_policy': 0,
        'browser.shell.checkDefaultBrowser': false,
        'dom.webgpu.enabled': true,
        'gfx.webgpu.force-enabled': true,
        'full-screen-api.allow-trusted-requests-only': false,
        'devtools.debugger.remote-enabled': true,
        'devtools.debugger.prompt-connection': false,
      },
    });
    let rdpClient: RdpClient | undefined;
    try {
      rdpClient = await RdpClient.connect(debuggerPort, 120_000);
      await rdpClient.installTemporaryAddon(extensionPath);
      const settleDeadline = Date.now() + 5_000;
      for (;;) {
        if (await closeExtensionPages(context) > 0) break;
        if (Date.now() >= settleDeadline) break;
        await delay(200);
      }
      await delay(500);
      await use(context);
    } finally {
      rdpClient?.disconnect();
      await context.close();
      await rm(profile, { recursive: true, force: true });
    }
  }, { scope: 'worker' }],

  extensionPage: async ({ extensionContext }, use) => {
    let page: Page;
    try {
      page = await extensionContext.newPage();
    } catch {
      await closeExtensionPages(extensionContext);
      await delay(500);
      page = await extensionContext.newPage();
    }
    await page.bringToFront();
    await use(page);
    await page.close();
  },
});

type SelfTestCheck = {
  name: string;
  pass?: boolean;
  skipped?: boolean;
  detail?: string;
};

test('injects overlays into same-origin and CORS videos and gates the small video', async ({ extensionPage: page }) => {
  await page.goto('/media.html');
  await expect(page.locator('video[data-anime4k-video-id]')).toHaveCount(3);
  await expect(page.locator(OVERLAY_SELECTOR)).toHaveCount(3);
  const smallDisplay = await page.evaluate(() => {
    const small = document.querySelector<HTMLVideoElement>('#small-video')!;
    const host = document.querySelector<HTMLElement>(
      `[data-anime4k-overlay-host="${CSS.escape(small.dataset.anime4kVideoId || '')}"]`,
    )!;
    return getComputedStyle(host).display;
  });
  expect(smallDisplay).toBe('none');
});

test('firefox self-test fixture passes every check', async ({ extensionPage: page }) => {
  test.setTimeout(240_000);
  const token = randomUUID();
  const forceNoAdapter = process.env.E2E_FIREFOX_FORCE_NO_ADAPTER === '1';
  const resultTimeout = Number(process.env.E2E_FIREFOX_TIMEOUT || 180_000);
  await page.goto(
    `/firefox-self-test.html?token=${encodeURIComponent(token)}&forceNoAdapter=${forceNoAdapter ? '1' : '0'}`,
  );
  await page.bringToFront();
  await page.waitForFunction(
    () => document.title === 'Anime4K E2E PASS' || document.title === 'Anime4K E2E FAIL',
    undefined,
    { timeout: resultTimeout },
  );
  const title = await page.title();
  const checks = await page.evaluate(() => {
    const raw = sessionStorage.getItem('anime4k-e2e-results') || '[]';
    return JSON.parse(raw) as SelfTestCheck[];
  });
  const failed = checks.filter(check => !check.skipped && !check.pass);
  const skipped = checks.filter(check => check.skipped);
  expect(
    failed,
    failed.map(check => `${check.name}${check.detail ? `: ${check.detail}` : ''}`).join('\n'),
  ).toEqual([]);
  expect(title).toBe('Anime4K E2E PASS');
  if (process.env.ANIME4K_REQUIRE_E2E_CAPABILITIES === '1') {
    expect(
      skipped.map(check => check.name),
      'required Firefox E2E capability is unavailable',
    ).toEqual([]);
  }
});
