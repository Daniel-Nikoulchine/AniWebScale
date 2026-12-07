#!/usr/bin/env node
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { cmd as webExt } from 'web-ext';
import path from 'node:path';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import { execSync } from 'node:child_process';

const workspace = path.resolve(dirname(fileURLToPath(import.meta.url)), '../..');
let ORIGIN = '';
const HOST_BIN = path.join(workspace, 'native/linux-host/build/aniwebscale-ncnn-host');
const ESBUILD_BIN = path.join(workspace, 'node_modules', '.bin', 'esbuild');

const server = createServer((request, response) => {
  const url = new URL(request.url || '/', ORIGIN);
  if (url.pathname === '/__health') { response.writeHead(200); response.end('ok'); return; }
  if (url.pathname === '/' || url.pathname === '/page.html') {
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end('<!doctype html><html><head><title>NATIVETEST idle</title></head><body>x</body></html>');
    return;
  }
  response.writeHead(404); response.end();
});

await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const { port: PORT } = server.address();
ORIGIN = `http://127.0.0.1:${PORT}`;

function framedWrite(proc, obj) {
  const data = Buffer.from(JSON.stringify(obj));
  const len = Buffer.alloc(4);
  len.writeUInt32LE(data.length);
  proc.stdin.cork?.();
  proc.stdin.write(Buffer.concat([len, data]));
  proc.stdin.uncork?.();
}
function framedRead(proc) {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    const onData = (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length < 4) return;
      const len = buffer.readUInt32LE(0);
      if (buffer.length < 4 + len) return;
      proc.stdout.removeListener('data', onData);
      proc.stdout.removeListener('end', onEnd);
      resolve(JSON.parse(buffer.subarray(4, 4 + len).toString()));
    };
    const onEnd = () => {
      proc.stdout.removeListener('data', onData);
      reject(new Error('host stdout ended before a framed reply'));
    };
    proc.stdout.on('data', onData);
    proc.stdout.once('end', onEnd);
  });
}

const host = spawn(HOST_BIN, [], { stdio: ['pipe', 'pipe', 'pipe'] });
host.stderr.on('data', d => console.error('[host]', d.toString().trim().split('\n').slice(-2).join('\n').slice(0, 300)));
framedWrite(host, { type: 'hello', protocolVersion: 3, requestId: 't1' });
const hello = await framedRead(host);
const TEST_PORT = hello.httpPort;
const TEST_TOKEN = hello.httpToken;
console.log('[nativetest] host ready on 127.0.0.1:' + TEST_PORT);

mkdirSync(path.join(workspace, '.tmp/nativetest'), { recursive: true });
writeFileSync(path.join(workspace, '.tmp/nativetest/test-entry.ts'), `
const TESTPORT = ${TEST_PORT};
const TESTTOKEN = '${TEST_TOKEN}';
// eslint-disable-next-line
import { RealEsrganNativeVulkanClient } from '../../src/core/realesrgan-native-vulkan-client';

(async () => {
  const trail: string[] = [];
  const title = (text: string) => { trail.push(text); document.title = 'NATIVETEST-TRAIL ' + trail.length + ':' + trail.join('|').slice(-120); };
  title('E');
  try {
    // Bisection step 1: plain fetch to the endpoint, exactly the client's shape
    const w0 = 480, h0 = 270;
    const rgba0 = new Uint8Array(w0 * h0 * 4);
    rgba0[w0 * h0 * 4 - 1] = 255;
    const resp = await fetch('http://127.0.0.1:' + TESTPORT + '/upscale?token=' + TESTTOKEN + '&w=480&h=270', {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: rgba0,
    });
    const buf0 = await resp.arrayBuffer();
    if (!resp.ok || buf0.byteLength !== w0 * 4 * h0 * 4 * 4) throw new Error('invalid HTTP frame');
    title('S1+' + buf0.byteLength);
  } catch (e0) {
    title('S1FAIL');
    return;
  }
  try {
    // Bisection step 2a: replicate the client's EXACT queryEndpoint shape
    interface HttpEndpointReply { ok: boolean; port?: number; token?: string; }
    const qReply = await Promise.race([
      chrome.runtime.sendMessage({ type: 'REALESRGAN_HTTP_INFO' }),
      new Promise(resolve => setTimeout(() => resolve('timeout'), 10_000)),
    ]) as HttpEndpointReply | 'timeout' | null;
    if (qReply === 'timeout') { title('S2A-TO'); return; }
    if (!qReply || !qReply.ok) { title('S2A-NR'); return; }
    title('S2A+');
  } catch (e2a) {
    title('S2AFAIL');
    return;
  }
  try {
    const client = await RealEsrganNativeVulkanClient.create();
    if (!client) { title('FAIL client-null'); return; }
    title('S2B+');
    // 480x270 deterministic frame
    const w = 480, h = 270;
    const planar = new Float32Array(w * h * 3);
    for (let i = 0; i < w * h; i++) {
      planar[i] = (i % 255) / 255;
      planar[i + w * h] = ((i * 7) % 255) / 255;
      planar[i + 2 * w * h] = ((i * 13) % 255) / 255;
    }
    title('S2C');
    const result = await client.runFrame('unused', null, w, h, planar);
    if (result.width !== w * 4 || result.height !== h * 4 || result.data.length !== w * 4 * h * 4 * 4) {
      throw new Error('invalid client frame');
    }
    title('OK ' + result.data.length);
  } catch (e) {
    const m = (e && (e as Error).message) ? (e as Error).message : String(e);
    title('FAIL ' + m.slice(0, 60));
  }
})();
`);
const bundleEntry = path.join(workspace, '.tmp/nativetest/test-entry.ts');
execSync(
  `"${ESBUILD_BIN}" ${bundleEntry} --bundle --format=iife --outfile=.tmp/nativetest/client-bundle.js --define:__ANIME4K_E2E__=true`,
  { cwd: workspace, stdio: 'inherit' },
);

const tmp = mkdtempSync(path.join(os.tmpdir(), 'nativetest-'));
writeFileSync(path.join(tmp, 'manifest.json'), JSON.stringify({
  manifest_version: 3,
  name: 'nativetest',
  version: '1.0',
  browser_specific_settings: { gecko: { id: 'nativetest@example.com', strict_min_version: '115.0' } },
  background: { scripts: ['background.js'] },
  content_scripts: [{ matches: ['http://*/*', 'https://*/*'], js: ['client-bundle.js'] }],
}));
writeFileSync(path.join(tmp, 'background.js'), `
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.type === 'REALESRGAN_HTTP_INFO') {
    sendResponse({ ok: true, port: ${TEST_PORT}, token: '${TEST_TOKEN}' });
  }
  return false;
});
`);
writeFileSync(path.join(tmp, 'client-bundle.js'), readFileSync(path.join(workspace, '.tmp/nativetest/client-bundle.js')));

const runner = await webExt.run({
  sourceDir: tmp,
  target: ['firefox-desktop'],
  firefox: process.env.E2E_FIREFOX_BINARY,
  startUrl: [`${ORIGIN}/page.html`],
  args: ['-headless'],
  pref: { 'xpinstall.signatures.required': false },
  noInput: true,
  noReload: true,
  verbose: false,
});

const deadline = Date.now() + 60_000;
let titles = [];
try {
  while (Date.now() < deadline) {
    const desktopRunner = runner.extensionRunners?.find(c => c.getName?.() === 'Firefox Desktop');
    const remote = desktopRunner?.remoteFirefox;
    const root = await remote?.client.request({ to: 'root', type: 'listTabs' }).catch(() => null);
    titles = (root?.tabs ?? []).slice(0, 6).map(t => t.title ?? '?');
    if (titles.some(title => /NATIVETEST-TRAIL.*(?:OK \d+|FAIL|S2A-TO|S2A-NR)/.test(title))) break;
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  console.log('[nativetest] TITLES:', JSON.stringify(titles));
  runner.extensionRunners?.find(c => c.getName?.() === 'Firefox Desktop')?.remoteFirefox?.disconnect?.();
} finally {
  await runner.exit().catch(() => {});
  rmSync(tmp, { recursive: true, force: true });
  server.close();
  host.kill();
  host.stdin?.destroy?.();
}

if (!titles.some(title => /NATIVETEST-TRAIL.*\|OK 8294400$/.test(title))) {
  throw new Error('Firefox native-client frame failed or timed out: ' + JSON.stringify(titles));
}
console.log('PASS: native client returned a 1920x1080 RGBA frame from Firefox.');
