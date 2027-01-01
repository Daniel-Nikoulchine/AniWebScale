import type { RealEsrganPhaseStats, RealEsrganPrecision } from '../types';

export interface RealEsrganPhaseSample {
  readbackMs: number;
  inferMs: number;
  composeMs: number;
  usedRunner: boolean;
  servedNative: boolean;
  composedOnGpu: boolean;
}

function emptyTotals() {
  return { count: 0, readbackMs: 0, inferMs: 0, composeMs: 0, runner: 0, native: 0, gpuCompose: 0 };
}

export class RealEsrganPhaseRecorder {
  private totals = emptyTotals();

  public record(sample: RealEsrganPhaseSample): void {
    const totals = this.totals;
    totals.count += 1;
    totals.readbackMs += sample.readbackMs;
    totals.inferMs += sample.inferMs;
    totals.composeMs += sample.composeMs;
    if (sample.usedRunner) totals.runner += 1;
    if (sample.servedNative) totals.native += 1;
    if (sample.composedOnGpu) totals.gpuCompose += 1;
  }

  public take(precision: RealEsrganPrecision): RealEsrganPhaseStats | null {
    const { count, readbackMs, inferMs, composeMs, runner, native, gpuCompose } = this.totals;
    if (count === 0) return null;
    this.totals = emptyTotals();
    return {
      readbackMs: readbackMs / count,
      inferMs: inferMs / count,
      composeMs: composeMs / count,
      runnerPct: (runner / count) * 100,
      nativePct: (native / count) * 100,
      gpuComposePct: (gpuCompose / count) * 100,
      precision,
      count,
    };
  }
}
