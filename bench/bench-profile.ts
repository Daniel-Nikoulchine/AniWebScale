import { existsSync, readFileSync } from 'node:fs';
import { test } from 'vitest';

export const BENCH_PROFILE = { time: 200, iterations: 5 };

interface BenchOptions {
  time?: number;
  warmupTime?: number;
  iterations?: number;
}

const baselineDir = process.env.ANIME4K_BENCH_BASELINE;
const writeBaseline = process.env.ANIME4K_BENCH_WRITE === '1';
const maxRatio = Number(process.env.ANIME4K_BENCH_MAX_RATIO ?? 2);

function baselineFileFor(qualifiedName: string): string {
  let hash = 5381;
  for (const char of qualifiedName) {
    hash = ((hash * 33) ^ (char.codePointAt(0) ?? 0)) >>> 0;
  }
  const slug = qualifiedName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return `${slug}-${hash.toString(16)}.json`;
}

export function bench(name: string, fn: () => void, options?: BenchOptions): void {
  const profile = { ...BENCH_PROFILE, ...(options ?? {}) };
  test(name, async (context) => {
    const { bench } = context;
    const suiteNames: string[] = [];
    let suite: typeof context.task.suite = context.task.suite;
    while (suite) {
      suiteNames.unshift(suite.name);
      suite = suite.suite;
    }
    const baselineFile = baselineFileFor([...suiteNames, name].join(' > '));
    if (baselineDir) {
      const baselinePath = `${baselineDir}/${baselineFile}`;
      if (!existsSync(baselinePath)) throw new Error(`No baseline for ${name}. Run npm run bench:js:save.`);
      const baseline = JSON.parse(readFileSync(baselinePath, 'utf8')) as { latency: { p50: number } };
      const result = await bench(name, fn).run(profile);
      const ratio = result.latency.p50 / baseline.latency.p50;
      if (!(ratio <= maxRatio)) {
        throw new Error(`${name} took ${ratio.toFixed(2)}x its baseline median; the limit is ${maxRatio}x.`);
      }
    } else if (writeBaseline) {
      await bench(name, { writeResult: `bench/baselines/${baselineFile}` }, fn).run(profile);
    } else {
      await bench(name, fn).run(profile);
    }
  });
}
