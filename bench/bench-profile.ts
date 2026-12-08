import { bench as vitestBench } from 'vitest';

export const BENCH_PROFILE = { time: 200, warmupTime: 50, iterations: 5 };

export function bench(name: string, fn: () => void, _options?: unknown): void {
  vitestBench(name, fn, BENCH_PROFILE);
}
