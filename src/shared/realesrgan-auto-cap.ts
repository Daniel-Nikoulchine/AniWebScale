export const REALESRGAN_CAP_LADDER = [480, 432, 405, 360] as const;

export type RealEsrganCapHeight = (typeof REALESRGAN_CAP_LADDER)[number];

export function isRealEsrganCapHeight(value: unknown): value is RealEsrganCapHeight {
  return typeof value === 'number'
    && (REALESRGAN_CAP_LADDER as readonly number[]).includes(value);
}

export const AUTO_CAP_DOWN_COOLDOWN_MS = 5000;
export const AUTO_CAP_UP_WINDOW_MS = 15000;
export const AUTO_CAP_HEADROOM_RATIO = 0.6;

export interface AutoCapSample {
  warning: boolean;
  inferMs: number | null;
  frameBudgetMs: number | null;
  now: number;
}

export class RealEsrganAutoCap {
  private userCap: RealEsrganCapHeight;
  private override: RealEsrganCapHeight | null = null;
  private lastStepAt = -AUTO_CAP_DOWN_COOLDOWN_MS;
  private headroomSince: number | null = null;

  constructor(userCap: RealEsrganCapHeight) {
    this.userCap = userCap;
  }

  get effectiveCap(): RealEsrganCapHeight {
    if (this.override === null) return this.userCap;
    return this.override > this.userCap ? this.userCap : this.override;
  }

  get hasOverride(): boolean {
    return this.effectiveCap !== this.userCap;
  }

  reset(userCap: RealEsrganCapHeight, now = 0): void {
    this.userCap = userCap;
    this.override = null;
    this.lastStepAt = now;
    this.headroomSince = null;
  }

  onStats(sample: AutoCapSample): RealEsrganCapHeight | null {
    const cap = this.effectiveCap;
    if (sample.warning) {
      this.headroomSince = null;
      const down = nextCapDown(cap);
      if (down === null) return null;
      if (sample.now - this.lastStepAt < AUTO_CAP_DOWN_COOLDOWN_MS) return null;
      this.override = down;
      this.lastStepAt = sample.now;
      return down;
    }
    const budget = sample.frameBudgetMs;
    const inferMs = sample.inferMs;
    if (budget === null || inferMs === null || inferMs >= budget * AUTO_CAP_HEADROOM_RATIO) {
      this.headroomSince = null;
      return null;
    }
    if (this.override === null || this.effectiveCap >= this.userCap) {
      this.headroomSince = null;
      return null;
    }
    if (this.headroomSince === null) this.headroomSince = sample.now;
    if (sample.now - this.headroomSince < AUTO_CAP_UP_WINDOW_MS) return null;
    if (sample.now - this.lastStepAt < AUTO_CAP_DOWN_COOLDOWN_MS) return null;
    const up = nextCapUp(this.effectiveCap);
    this.headroomSince = null;
    if (up === null || up > this.userCap) {
      this.override = null;
      this.lastStepAt = sample.now;
      return this.userCap;
    }
    this.override = up;
    this.lastStepAt = sample.now;
    return up;
  }
}

export function nextCapDown(cap: RealEsrganCapHeight): RealEsrganCapHeight | null {
  const index = REALESRGAN_CAP_LADDER.indexOf(cap);
  if (index < 0) return null;
  return REALESRGAN_CAP_LADDER[index + 1] ?? null;
}

export function nextCapUp(cap: RealEsrganCapHeight): RealEsrganCapHeight | null {
  const index = REALESRGAN_CAP_LADDER.indexOf(cap);
  if (index <= 0) return null;
  return REALESRGAN_CAP_LADDER[index - 1] ?? null;
}
