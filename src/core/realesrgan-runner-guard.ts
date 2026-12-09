import {
  REALESRGAN_ERROR_CODES,
  REALESRGAN_TRANSIENT_ERROR_CODES,
  formatRealEsrganError,
  realEsrganErrorCodeOf,
} from '../shared/realesrgan-error-codes';
import { log } from '../utils/logger';

interface RealEsrganRunnerGuardEvents {
  maxTimeouts?: number;
  onTimeout?: (attempt: number, max: number, error: unknown) => void;
  onRunnerDead?: (error: unknown) => unknown;
  warmFallback?: () => Promise<unknown>;
}

export class RealEsrganRunnerGuard {
  private timeouts = 0;
  private readonly maxTimeouts: number;
  private readonly events: RealEsrganRunnerGuardEvents;
  dead = false;

  constructor(events: RealEsrganRunnerGuardEvents = {}) {
    this.events = events;
    this.maxTimeouts = events.maxTimeouts ?? 3;
  }

  async guard<T>(task: () => Promise<T>): Promise<T> {
    try {
      const result = await task();
      this.timeouts = 0;
      return result;
    } catch (error) {
      const code = realEsrganErrorCodeOf(error);
      const transient = code !== null && REALESRGAN_TRANSIENT_ERROR_CODES.includes(code);
      this.timeouts = transient ? this.timeouts + 1 : Number.MAX_SAFE_INTEGER;
      if (this.timeouts < this.maxTimeouts) {
        this.events.onTimeout?.(this.timeouts, this.maxTimeouts, error);
        throw error;
      }
      this.dead = true;
      try {
        await this.events.onRunnerDead?.(error);
      } catch (escalationError) {
        log.warn(formatRealEsrganError(REALESRGAN_ERROR_CODES.WORKER_FAILED,
          'runner-dead escalation failed; continuing with fallback warmup'), escalationError);
      }
      try {
        await this.events.warmFallback?.();
      } catch (error) { log.debug('[RealESRGAN] Fallback warmup failed', error); }
      throw error;
    }
  }
}
