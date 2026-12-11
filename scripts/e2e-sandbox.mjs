#!/usr/bin/env node

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const workspace = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function which(bin) {
  const dirs = (process.env.PATH || '').split(path.delimiter);
  for (const d of dirs) {
    const p = path.join(d, bin);
    if (existsSync(p)) return p;
  }
  return null;
}

function parseArgs(argv) {
  let type = 'chromium';
  let cmdStart = argv.indexOf('--');
  let extra = [];
  let typeArgIdx = argv.indexOf('--type');
  if (typeArgIdx !== -1 && argv[typeArgIdx + 1]) {
    type = argv[typeArgIdx + 1];
  }
  if (cmdStart !== -1) {
    extra = argv.slice(cmdStart + 1);
  } else {
    const afterType = typeArgIdx !== -1 ? argv.slice(typeArgIdx + 2) : argv.slice(2);
    if (afterType[0] === '--') extra = afterType.slice(1);
    else if (afterType.length) extra = afterType;
  }
  if (!extra.length) {
    console.error('e2e-sandbox: no command. Usage: node scripts/e2e-sandbox.mjs --type <chromium|firefox> -- <cmd> [args]');
    process.exit(2);
  }
  return { type, command: extra };
}

const { type, command } = parseArgs(process.argv.slice(2));

if (process.platform === 'win32' && command[0] === 'playwright') {
  const cliPath = path.join(workspace, 'node_modules', '@playwright', 'test', 'cli.js');
  if (existsSync(cliPath)) {
    command.splice(0, 1, process.execPath, cliPath);
  }
}
const useBwrap = process.env.E2E_NO_BWRAP !== '1' && which('bwrap');
const useXvfb = type === 'firefox' && process.env.E2E_USE_XVFB === '1' && which('xvfb-run') && which('Xvfb');

if (!useBwrap) {
  console.log(`[e2e-sandbox] bwrap disabled or not found — running directly (${type})`);
}
if (type === 'firefox' && process.env.E2E_USE_XVFB === '1' && !useXvfb) {
  console.log('[e2e-sandbox] E2E_USE_XVFB=1 but Xvfb not found — falling back to headless');
}

function buildBwrapArgs() {
  if (!useBwrap) return null;
  const args = [
    '--die-with-parent',
    '--unshare-pid',
    '--unshare-uts',
    '--unshare-ipc',
    '--proc', '/proc',
    '--dev', '/dev',
  ];

  const driSrc = '/dev/dri';
  const shmSrc = '/dev/shm';
  const sndSrc = '/dev/snd';

  args.push('--ro-bind', '/usr', '/usr');
  args.push('--ro-bind', '/etc', '/etc');
  if (existsSync('/opt')) args.push('--ro-bind-try', '/opt', '/opt');
  if (existsSync('/sys')) args.push('--ro-bind', '/sys', '/sys');
  if (existsSync('/var')) args.push('--ro-bind-try', '/var', '/var');
  if (existsSync('/run')) args.push('--ro-bind-try', '/run', '/run');

  args.push('--symlink', 'usr/lib', '/lib');
  args.push('--symlink', 'usr/lib', '/lib64');
  args.push('--symlink', 'usr/bin', '/bin');
  args.push('--symlink', 'usr/bin', '/sbin');

  args.push('--bind', workspace, workspace);
  const home = process.env.HOME;
  if (home && existsSync(home)) {
    args.push('--bind', home, home);
    if (process.env.E2E_SCOPED_HOME === '1') {
      const scopedHome = path.join(workspace, '.tmp', 'e2e-home');
      mkdirSync(scopedHome, { recursive: true });
      args.push('--bind', scopedHome, home);
    }
  }

  args.push('--tmpfs', '/tmp');

  const x11Sock = '/tmp/.X11-unix';
  if (existsSync(x11Sock)) {
    args.push('--bind-try', x11Sock, x11Sock);
  }

  if (existsSync(driSrc)) args.push('--dev-bind-try', driSrc, driSrc);
  if (existsSync(shmSrc)) args.push('--bind-try', shmSrc, shmSrc);
  if (existsSync(sndSrc)) args.push('--dev-bind-try', sndSrc, sndSrc);
  for (const node of ['/dev/nvidia0', '/dev/nvidiactl', '/dev/nvidia-modeset', '/dev/nvidia-uvm', '/dev/kfd']) {
    if (existsSync(node)) args.push('--dev-bind-try', node, node);
  }
  const xdgRt = process.env.XDG_RUNTIME_DIR;
  if (xdgRt && existsSync(xdgRt)) {
    args.push('--bind-try', xdgRt, xdgRt);
  }


  args.push('--chdir', workspace);
  args.push('--');
  return args;
}

const bwrapArgs = buildBwrapArgs();

let finalCommand, finalArgs, finalEnv;

finalEnv = {
  ...process.env,
  E2E_SANDBOX: '1',
  ...(type === 'firefox' && !useXvfb && !process.env.E2E_FIREFOX_HEADLESS ? { E2E_FIREFOX_HEADLESS: '1' } : {}),
  ...(type === 'firefox' && useXvfb ? { GDK_BACKEND: 'x11', MOZ_ENABLE_WAYLAND: '0', MOZ_DISABLE_WAYLAND: '1' } : {}),
};

if (useXvfb) {
  const xvfbRun = which('xvfb-run');
  const xvfbArgs = ['-a', '--server-args=-screen 0 1920x1080x24 +extension RANDR'];
  if (useBwrap) {
    finalCommand = xvfbRun;
    finalArgs = [...xvfbArgs, 'bwrap', ...bwrapArgs, ...command];
  } else {
    finalCommand = xvfbRun;
    finalArgs = [...xvfbArgs, ...command];
  }
  console.log(`[e2e-sandbox] Xvfb+bwrap (${type}): ${finalCommand} ${finalArgs.join(' ')}`);
} else if (useBwrap) {
  finalCommand = 'bwrap';
  finalArgs = [...bwrapArgs, ...command];
  console.log(`[e2e-sandbox] bwrap (${type}): bwrap ${finalArgs.join(' ')}`);
} else {
  finalCommand = command[0];
  finalArgs = command.slice(1);
  console.log(`[e2e-sandbox] direct (${type}): ${finalCommand} ${finalArgs.join(' ')}`);
}

const child = spawn(finalCommand, finalArgs, {
  stdio: 'inherit',
  env: finalEnv,
  cwd: workspace,
});

child.on('error', err => {
  console.error(`[e2e-sandbox] failed to spawn ${finalCommand}: ${err.message}`);
  process.exit(1);
});
child.on('exit', (code, signal) => {
  if (signal) {
    console.log(`[e2e-sandbox] killed by signal ${signal}`);
    process.kill(process.pid, signal);
  } else {
    process.exit(code ?? 1);
  }
});
