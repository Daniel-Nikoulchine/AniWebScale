import { test } from 'vitest';

export const BENCH_PROFILE = { time: 200, iterations: 5 };

const baselineDir = process.env.ANIME4K_BENCH_BASELINE;
const writeBaseline = process.env.ANIME4K_BENCH_WRITE === '1';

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

export function bench(name: string, fn: () => void, _options?: unknown): void {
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
      await bench.compare(
        bench(name, fn),
        bench.from(name, `${baselineDir}/${baselineFile}`),
        BENCH_PROFILE,
      );
    } else if (writeBaseline) {
      await bench(name, { writeResult: `artifacts/bench-baseline/${baselineFile}` }, fn).run(BENCH_PROFILE);
    } else {
      await bench(name, fn).run(BENCH_PROFILE);
    }
  });
}
