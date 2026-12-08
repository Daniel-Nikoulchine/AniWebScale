import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const workerJs = readFileSync(join(here, '../src/worker/realesrgan-inference-worker.js'), 'utf8');
const workerDts = readFileSync(join(here, '../src/worker/realesrgan-inference-worker.d.ts'), 'utf8');

const MIGRATED_MODULES = [
  'realesrgan-tile-geometry',
  'realesrgan-worker-protocol',
  'realesrgan-compose-kernels',
  'realesrgan-ort-shape-pinning',
  'realesrgan-e2e-knobs',
  'realesrgan-pixels',
] as const;

function workerExportNames(source: string): Set<string> {
  const names = new Set<string>();
  for (const match of source.matchAll(/^export\s+(?:async\s+)?function\s+([A-Za-z0-9_$]+)/gm)) {
    names.add(match[1]);
  }
  for (const match of source.matchAll(/^export\s+const\s+([A-Za-z0-9_$]+)/gm)) {
    names.add(match[1]);
  }
  for (const match of source.matchAll(/^export\s*\{([^}]*)\}/gm)) {
    for (const part of match[1].split(',')) {
      const name = part.trim().split(/\s+as\s+/).pop()?.trim();
      if (name) names.add(name);
    }
  }
  return names;
}

function declarationNames(source: string): Set<string> {
  const names = new Set<string>();
  for (const match of source.matchAll(/^export\s+declare\s+(?:function|const|let|class)\s+([A-Za-z0-9_$]+)/gm)) {
    names.add(match[1]);
  }
  return names;
}

describe('worker .d.ts drift', () => {
  const exported = workerExportNames(workerJs);
  const declared = declarationNames(workerDts);

  it('every worker export is declared', () => {
    const missing = [...exported].filter(name => !declared.has(name)).sort();
    expect(missing).toEqual([]);
  });

  it('every declaration names a real worker export', () => {
    const stale = [...declared].filter(name => !exported.has(name)).sort();
    expect(stale).toEqual([]);
  });
});

describe('canonical TS sources', () => {
  it('have no hand-maintained JS or d.ts beside the TS source', () => {
    for (const name of MIGRATED_MODULES) {
      expect(existsSync(join(here, `../src/shared/${name}.ts`))).toBe(true);
      expect(existsSync(join(here, `../src/shared/${name}.js`))).toBe(false);
      expect(existsSync(join(here, `../src/shared/${name}.d.ts`))).toBe(false);
    }
  });

  it('worker copies match the canonical TS sources', () => {
    const generator = join(here, '../scripts/generate-worker-tiling.mjs');
    const output = execFileSync(process.execPath, [generator, '--check'], { encoding: 'utf8' });
    expect(output).toContain('matches the canonical source');
  });
});
