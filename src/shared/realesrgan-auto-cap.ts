const REALESRGAN_CAP_LADDER = [2160, 1440, 1080, 720, 480, 432, 405, 360] as const;

export type RealEsrganCapHeight = (typeof REALESRGAN_CAP_LADDER)[number];

export function isRealEsrganCapHeight(value: unknown): value is RealEsrganCapHeight {
  return typeof value === 'number'
    && (REALESRGAN_CAP_LADDER as readonly number[]).includes(value);
}

export function textureInferenceLimit(
  width: number, height: number, maxPixels: number, maxSide: number,
): { cap: RealEsrganCapHeight; height: number } | null {
  const fits = (h: number) => {
    const w = Math.max(1, Math.round(width * h / height));
    return w <= maxSide && h <= maxSide && w * h <= maxPixels;
  };
  if (fits(height)) return null;
  for (const cap of REALESRGAN_CAP_LADDER) {
    if (cap < height && fits(cap)) return { cap, height: cap };
  }
  const minimumCap = REALESRGAN_CAP_LADDER[REALESRGAN_CAP_LADDER.length - 1]!;
  let h = Math.min(height, minimumCap) - 1;
  while (h > 0 && !fits(h)) h--;
  if (!h) throw new Error('RealESRGAN cannot fit this aspect ratio within the texture limits.');
  return { cap: minimumCap, height: h };
}

export const AUTO_CAP_DOWN_COOLDOWN_MS = 5000;
export const AUTO_CAP_UP_WINDOW_MS = 15000;
const AUTO_CAP_HEADROOM_RATIO = 0.6;

interface AutoCapSample {
  warning: boolean;
  inferMs: number | null;
  frameBudgetMs: number | null;
  now: number;
  enhancedFps?: number | null;
  presentationFps?: number | null;
}

const AUTO_CAP_PACING_RECOVERY_RATIO = 0.9;

function pacingHasHeadroom(sample: AutoCapSample): boolean {
  if (sample.enhancedFps == null || sample.presentationFps == null || sample.presentationFps <= 0) {
    return true;
  }
  return sample.enhancedFps >= sample.presentationFps * AUTO_CAP_PACING_RECOVERY_RATIO;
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

  reset(userCap: RealEsrganCapHeight, now = 0): void {
    this.userCap = userCap;
    this.override = null;
    this.lastStepAt = now;
    this.headroomSince = null;
  }

  onStats(sample: AutoCapSample, limit: RealEsrganCapHeight | null = null): RealEsrganCapHeight | null {
    const ceiling = limit !== null && limit < this.userCap ? limit : this.userCap;
    const cap = this.effectiveCap < ceiling ? this.effectiveCap : ceiling;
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
    if (budget === null || inferMs === null || inferMs >= budget * AUTO_CAP_HEADROOM_RATIO
      || !pacingHasHeadroom(sample)) {
      this.headroomSince = null;
      return null;
    }
    if (cap >= ceiling) {
      this.headroomSince = null;
      return null;
    }
    if (this.headroomSince === null) this.headroomSince = sample.now;
    if (sample.now - this.headroomSince < AUTO_CAP_UP_WINDOW_MS) return null;
    if (sample.now - this.lastStepAt < AUTO_CAP_DOWN_COOLDOWN_MS) return null;
    const up = nextCapUp(cap);
    this.headroomSince = null;
    if (up === null || up > ceiling) return null;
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
