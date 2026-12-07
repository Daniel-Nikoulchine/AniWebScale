const OVERLOAD_WINDOW_MS = 2000;

export class OverloadTracker {
  private overloadedSince: number | null = null;

  reset(): void {
    this.overloadedSince = null;
  }

  recordSample(overloaded: boolean, now: number = performance.now()): boolean {
    if (overloaded) {
      if (this.overloadedSince === null) this.overloadedSince = now;
    } else {
      this.overloadedSince = null;
    }
    return this.overloadedSince !== null && now - this.overloadedSince >= OVERLOAD_WINDOW_MS;
  }

  get isOverloaded(): boolean {
    return this.overloadedSince !== null;
  }
}
