import { createServer } from 'node:http';
import { renderClipPage } from './realesrgan-clip-page.mjs';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path, { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cmd as webExt } from 'web-ext';
import {
  E2E_BRIDGE_ACTIONS,
  E2E_BRIDGE_MESSAGE,
  E2E_KNOBS,
  e2eKnobQueryKeys,
  knobBridgeFromQuery,
  knobQueryFromEnv,
} from '../../src/shared/realesrgan-e2e-knobs.js';

const workspace = path.resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const sourceDir = path.join(workspace, 'dist-firefox');
const clipPath = path.join(workspace, 'tests/fixtures/one_piece_clip.mp4');
let ORIGIN = '';
const firefoxBinary = process.env.E2E_FIREFOX_BINARY;
const firefoxHeadless = process.env.E2E_FIREFOX_HEADLESS === '1';
const collectSeconds = Number(process.env.E2E_REALESRGAN_SECONDS || 40);
const TARGET_WORKSPACE = Number(process.env.E2E_WORKSPACE || 3);

if (!firefoxBinary || !existsSync(firefoxBinary)) {
  console.error('Set E2E_FIREFOX_BINARY to the zen/firefox binary path.');
  process.exit(2);
}
if (!existsSync(path.join(sourceDir, 'manifest.json'))) {
  console.error('dist-firefox is missing. Run npm run build:firefox first.');
  process.exit(2);
}
if (!existsSync(clipPath)) {
  console.error('tests/fixtures/one_piece_clip.mp4 is missing.');
  process.exit(2);
}

const consoleLines = [];
const server = createServer((request, response) => {
  const url = new URL(request.url || '/', ORIGIN);
  if (url.pathname === '/__health') {
    response.writeHead(200); response.end('ok'); return;
  }
  if (url.pathname === '/clip.html' || url.pathname === '/') {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    const e2ePayload = {};
    for (const knob of E2E_KNOBS) {
      if (!knob.bridge) continue;
      const value = knobBridgeFromQuery(knob, url.searchParams.get(knob.query));
      if (value !== undefined) e2ePayload[knob.bridge] = value;
    }
    const e2eDataJson = JSON.stringify({
      actions: E2E_BRIDGE_ACTIONS,
      messages: E2E_BRIDGE_MESSAGE,
      queryKeys: e2eKnobQueryKeys(),
      payload: e2ePayload,
      forceOverload: url.searchParams.get('forceOverload') === '1',
    }).replace(/</g, '\\u003c');
    response.end(renderClipPage(e2eDataJson));
    return;
  }
  if (url.pathname === '/__console') {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      try {
        const value = JSON.parse(body);
        const line = `[${value.level}] ${value.text}`;
        consoleLines.push(line);
        console.log('PAGE', line);
      } catch { void 0; }
      response.writeHead(204); response.end();
    });
    return;
  }
  if (url.pathname === '/one_piece_clip.mp4') {
    const stat = statSync(clipPath);
    const base = {
      'content-type': 'video/mp4',
      'accept-ranges': 'bytes',
      'cache-control': 'no-store',
    };
    const range = request.headers.range;
    if (!range) {
      response.writeHead(200, { ...base, 'content-length': stat.size });
      response.end(readFileSync(clipPath));
      return;
    }
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    const start = match?.[1] ? Number(match[1]) : 0;
    const end = Math.min(match?.[2] ? Number(match[2]) : stat.size - 1, stat.size - 1);
    if (!match || start > end || start >= stat.size) {
      response.writeHead(416, { ...base, 'content-range': `bytes */${stat.size}` });
      response.end(); return;
    }
    const stream = readFileSync(clipPath).subarray(start, end + 1);
    response.writeHead(206, { ...base, 'content-length': stream.length, 'content-range': `bytes ${start}-${end}/${stat.size}` });
    response.end(stream);
    return;
  }
  response.writeHead(404); response.end('not found');
});

await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const { port: PORT } = server.address();
ORIGIN = `http://127.0.0.1:${PORT}`;
console.log(`clip server at ${ORIGIN}/clip.html`);

const isSandboxed = process.env.E2E_SANDBOX === '1';
let originalWorkspaceId = null;
let originalMonitor = null;
if (!isSandboxed) try {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const run = promisify(execFile);
  const hyprEval = code => run('hyprctl', ['eval', code]);
  try {
    const { stdout } = await run('hyprctl', ['activeworkspace', '-j']);
    originalWorkspaceId = JSON.parse(stdout)?.id ?? null;
  } catch { void 0; }
  try {
    const { stdout } = await run('hyprctl', ['monitors', '-j']);
    const mons = JSON.parse(stdout);
    const focused = mons.find(m => m.focused);
    originalMonitor = focused?.name ?? null;
  } catch { void 0; }
  await hyprEval(`hl.dispatch(hl.dsp.focus({workspace="${TARGET_WORKSPACE}"}))`).catch(() => {});
  await hyprEval(`hl.dispatch(hl.dsp.workspace.move({monitor="HDMI-A-1"}))`).catch(() => {});
  await hyprEval(`hl.dispatch(hl.dsp.focus({workspace="${TARGET_WORKSPACE}"}))`).catch(() => {});
  await hyprEval(`hl.dispatch(hl.dsp.focus({monitor="HDMI-A-1"}))`).catch(() => {});
  await new Promise(r => setTimeout(r, 600));
  console.log(`pre-flight: pinned workspace ${TARGET_WORKSPACE} to HDMI-A-1 and focused it (orig ws ${originalWorkspaceId} on ${originalMonitor})`);
} catch (e) {
  console.warn(`pre-flight workspace setup failed: ${e.message}`);
}

const prefs = {
  'media.autoplay.default': 0,
  'media.autoplay.blocking_policy': 0,
  'browser.shell.checkDefaultBrowser': false,
  'dom.webgpu.enabled': true,
  'gfx.webgpu.force-enabled': true,
  'extensions.experiments.enabled': true,
  'xpinstall.signatures.required': false,
  'full-screen-api.allow-trusted-requests-only': false,
  'full-screen-api.warning.delay': 0,
  'full-screen-api.warning.timeout': 0,
  'browser.aboutwelcome.enabled': false,
  'browser.startup.homepage_override.mstone': 'ignore',
  'startup.homepage_welcome_url': 'about:blank',
  'startup.homepage_welcome_url.additional': '',
  'browser.startup.page': 0,
  'datareporting.policy.dataSubmissionPolicyAcceptedVersion': 2,
  'datareporting.policy.dataSubmissionPolicyNotifiedTime': '1600000000000',
  'browser.sessionstore.resume_session_once': false,
  'zen.welcome-screen.seen': true,
};

const runner = await webExt.run({
  sourceDir,
  target: ['firefox-desktop'],
  firefox: firefoxBinary,
  startUrl: [`${ORIGIN}/clip.html${(() => {
    const params = new URLSearchParams();
    for (const knob of E2E_KNOBS) {
      const value = knobQueryFromEnv(knob, process.env[knob.env]);
      if (value !== undefined) params.set(knob.query, value);
    }
    const query = params.toString();
    return query ? `?${query}` : '';
  })()}`],
  args: firefoxHeadless ? ['-headless'] : [],
  pref: prefs,
  noInput: true,
  noReload: true,
  verbose: false,
});

console.log(`kiosk spawning on workspace ${TARGET_WORKSPACE} (HDMI-A-1), keeping focus there until window appears...`);

console.log(`collecting console output for ${collectSeconds}s...`);
const clickDelay = isSandboxed ? 2 : Number(process.env.E2E_CLICK_DELAY || 8);
await new Promise(resolve => setTimeout(resolve, clickDelay * 1000));
if (isSandboxed) {
  console.log('[sandbox] skipping Hyprland/ydotool click — Xvfb handles fullscreen script-wise');
} else try {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const run = promisify(execFile);
  const { stdout } = await run('hyprctl', ['clients', '-j']);
  const clients = JSON.parse(stdout);
  const zenWindows = clients.filter(client => client.class?.toLowerCase().includes('zen')
    || client.initialClass?.toLowerCase().includes('zen'));
  if (zenWindows.length === 0) throw new Error('no zen window found in hyprctl clients');
  const clipWindow = zenWindows.find(client => /CLIP /i.test(client.title ?? ''));
  const isRegularBrowser = client => /\u2014 zen browser$/i.test(client.title ?? '');
  const fallback = zenWindows.filter(client => !isRegularBrowser(client));
  const pool = clipWindow ? [clipWindow] : (fallback.length ? fallback : zenWindows);
  const zen = pool.reduce((best, cur) => (cur.size[0] * cur.size[1] > best.size[0] * best.size[1] ? cur : best));
  console.log(`candidates: ${zenWindows.map(w => `"${w.title}" ${w.size}`).join(' | ')}; picked "${zen.title}"`);
  const hyprEval2 = code => run('hyprctl', ['eval', code]);
  try {
    await hyprEval2(`hl.dispatch(hl.dsp.focus({workspace="${TARGET_WORKSPACE}"}))`).catch(() => {});
    await hyprEval2(`hl.dispatch(hl.dsp.workspace.move({monitor="HDMI-A-1"}))`).catch(() => {});
    await hyprEval2(`hl.dispatch(hl.dsp.window.move({workspace="${TARGET_WORKSPACE}", window="address:${zen.address}"}))`).catch(() => {});
    console.log(`ensured kiosk window ${zen.address} on workspace ${TARGET_WORKSPACE} (HDMI-A-1)`);
    const { stdout: afterOut } = await run('hyprctl', ['clients', '-j']);
    const afterClients = JSON.parse(afterOut);
    const moved = afterClients.find(c => c.address === zen.address);
    if (moved) {
      zen.at = moved.at;
      zen.size = moved.size;
    }
  } catch (error) {
    console.warn(`ensure workspace ${TARGET_WORKSPACE} failed: ${error.message}`);
  }
  const cx = Math.floor(zen.at[0] + zen.size[0] / 2);
  const cy = Math.floor(zen.at[1] + zen.size[1] / 2);
  console.log(`zen window at ${zen.at} size ${zen.size} (workspace ${TARGET_WORKSPACE} HDMI-A-1); clicking ${cx},${cy}`);
  let switchedForClick = false;
  try {
    await hyprEval2(`hl.dispatch(hl.dsp.focus({monitor="HDMI-A-1"}))`).catch(() => {});
    await hyprEval2(`hl.dispatch(hl.dsp.focus({workspace="${TARGET_WORKSPACE}"}))`).catch(() => {});
    await hyprEval2(`hl.dispatch(hl.dsp.cursor.move({x=${cx}, y=${cy}}))`).catch(() => {});
    switchedForClick = true;
    await new Promise(resolve => setTimeout(resolve, 500));
  } catch { void 0; }
  for (let attempt = 0; attempt < 6; attempt += 1) {
    await run('/usr/bin/ydotool', ['mousemove', '-a', String(cx), String(cy)]).catch(() => {});
    await run('/usr/bin/ydotool', ['click', '0xC0']).catch(async () => {
      await run('wtype', ['-k', 'space']).catch(() => {});
    });
    await new Promise(resolve => setTimeout(resolve, 2000));
    if (consoleLines.some(line => line.includes('fullscreen entered'))) {
      console.log(`fullscreen entered after ${attempt + 1} click(s)`);
      break;
    }
  }
  if (switchedForClick && originalWorkspaceId !== null && originalWorkspaceId !== TARGET_WORKSPACE) {
    try {
      await hyprEval2(`hl.dispatch(hl.dsp.focus({monitor="${originalMonitor ?? 'DP-3'}"}))`).catch(() => {});
      await hyprEval2(`hl.dispatch(hl.dsp.focus({workspace="${originalWorkspaceId}"}))`).catch(() => {});
      console.log(`restored workspace ${originalWorkspaceId} on ${originalMonitor}`);
    } catch { void 0; }
  }
} catch (error) {
  console.warn(`auto-click failed: ${error.message}`);
}
const collectDeadline = Date.now() + Math.max(15, collectSeconds - clickDelay) * 1000;
const fatalDuringCollect = /\[RealESRGAN:(?:worker-failed|worker-spawn-failed|worker-init-timeout|session-create-failed)\]/;
while (Date.now() < collectDeadline) {
  if (fatalDuringCollect.test(consoleLines.join('\n'))) break;
  await new Promise(resolve => setTimeout(resolve, 500));
}

const lines = consoleLines.join('\n');
const hasStamp = /content build 1\.0\.1[4-9]|content build 1\.\d+\.\d+/.test(lines);
const workerPaths = [...lines.matchAll(/runner composition path: (\S+)/g)].map(m => m[1]);
const nativeHttpPaths = [...lines.matchAll(/native-vulkan-gpu \(([^)]+)\)/g)].map(m => m[1]);
const nativeSrvggPaths = [...lines.matchAll(/native-srvgg \(([^)]+)\)/g)].map(m => m[1]);
const nativeHttpUsed = nativeHttpPaths.length > 0;
const nativeSrvggUsed = nativeSrvggPaths.length > 0;
const shapeMismatch = /Shape mismatch attempting to re-use buffer/.test(lines);
const workerSpawnFailed = /worker spawn failed|worker init handshake timed out/.test(lines);
const gpuCompose = workerPaths.some(p => p.includes('gpu-compose'));
const cpuTilesGpu = workerPaths.some(p => p.includes('cpu-tiles-gpu') || p.includes('cpu-tiles-batched-gpu') || p.includes('cpu-tiles-sequential-gpu'));
const cpuSingleGpu = workerPaths.some(p => p.includes('cpu-single-gpu'));
const wasmCompose = workerPaths.some(p => p.includes('-wasm'));
const mainThreadTookOver = /main-thread session takes over/.test(lines);
const codeHits = code => [...lines.matchAll(new RegExp(`\\[RealESRGAN:${code}\\]`, 'g'))].length;
const fatalCodes = ['worker-failed', 'worker-spawn-failed', 'worker-init-timeout', 'session-create-failed'];
const fatalCodeHits = fatalCodes.filter(code => codeHits(code) > 0);
const transientSummary = [
  'infer-retry', 'worker-timeout', 'native-frame-failed', 'native-frame-timeout', 'native-handshake-timeout',
].map(code => `${code}=${codeHits(code)}`).join(' ');
const workerFailed = codeHits('worker-failed') > 0;
const inferenceTimedOut = codeHits('worker-timeout') > 0;
const sessionCreateFailed = codeHits('session-create-failed') > 0;
const autoCapCodeHits = codeHits('auto-cap-step');
const statSamples = [...lines.matchAll(/\[clip-e2e\] stats infer=([\d.]+)ms readback=([\d.]+)ms compose=([\d.]+)ms fps=([\d.]+)(?: precision=(\S+))? n=(\d+)/g)]
  .map(m => ({ inferMs: Number(m[1]), fps: Number(m[4]), precision: m[5] ?? 'n/a' }));
const medianInfer = statSamples.length
  ? statSamples.map(s => s.inferMs).sort((a, b) => a - b)[statSamples.length >> 1]
  : null;
const forceOverload = process.env.E2E_FORCE_OVERLOAD === '1';
const autoCapStep1 = /auto-cap -> 432p/.test(lines);
const autoCapStep2 = /auto-cap -> 405p/.test(lines);

const checks = [
  { name: 'extension content script loaded', pass: hasStamp },
  { name: 'no Shape mismatch', pass: !shapeMismatch, detail: shapeMismatch ? 'shape mismatch seen' : '' },
  { name: 'no worker inference failure', pass: !workerFailed && !workerSpawnFailed && !sessionCreateFailed,
    detail: inferenceTimedOut ? 'tolerated transient timeouts (see transient counts)' : '' },
  { name: 'no fatal error codes', pass: fatalCodeHits.length === 0,
    detail: fatalCodeHits.length ? `codes=[${fatalCodeHits.join(',')}] transient ${transientSummary}` : `transient ${transientSummary}` },
  { name: 'native HTTP transport used (or worker fallback)', pass: nativeHttpUsed || nativeSrvggUsed || workerPaths.length > 0,
    detail: nativeSrvggUsed ? `srvgg frames=[${nativeSrvggPaths.slice(0, 3).join(', ')}]`
      : nativeHttpUsed ? `native frames=[${nativeHttpPaths.slice(0, 3).join(', ')}]` : `worker paths=[${[...new Set(workerPaths)].join(',')}]` },
  { name: 'GPU inference path used (native http / srvgg / cpu-tiles-gpu / gpu-compose / wasm / single)', pass: nativeHttpUsed || nativeSrvggUsed || cpuTilesGpu || cpuSingleGpu || wasmCompose || gpuCompose },
  { name: 'no main-thread takeover', pass: !mainThreadTookOver },
  ...(forceOverload ? [
    { name: 'auto-cap stepped 480 -> 432 live', pass: autoCapStep1 },
    { name: 'auto-cap stepped 432 -> 405 live', pass: autoCapStep2 },
    { name: 'auto-cap steps carry their code (2 ladder commits)', pass: autoCapCodeHits >= 2 },
  ] : []),
];
const precisionVotes = statSamples.map(s => s.precision);
const servedPrecision = precisionVotes.length
  ? [...new Set(precisionVotes)].sort((a, b) =>
      precisionVotes.filter(p => p === b).length - precisionVotes.filter(p => p === a).length)[0]
  : 'n/a';
console.log(`[stats] windows=${statSamples.length} medianInferMs=${medianInfer === null ? 'n/a' : medianInfer.toFixed(1)} servedPrecision=${servedPrecision}`);
console.log('---');
for (const check of checks) {
  console.log(`${check.pass ? 'PASS' : 'FAIL'}  ${check.name}${check.detail ? `: ${check.detail}` : ''}`);
}
const pass = checks.every(check => check.pass);

try {
  const desktopRunner = runner.extensionRunners?.find(candidate => candidate.getName?.() === 'Firefox Desktop');
  desktopRunner?.remoteFirefox?.disconnect?.();
  await runner.exit().catch(error => console.warn(`cleanup warning: ${error.message}`));
} finally {
  server.close();
}
process.exit(pass ? 0 : 1);
