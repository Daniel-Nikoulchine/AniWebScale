import { describe, expect, it } from 'vitest';
import { RealEsrganRunnerGuard } from '../src/core/realesrgan-runner-guard';
import {
  formatRealEsrganError,
  withRealEsrganCode,
  REALESRGAN_ERROR_CODES,
  REALESRGAN_TRANSIENT_ERROR_CODES,
} from '../src/shared/realesrgan-error-codes';

const REALESRGAN_FATAL_ERROR_CODES = [
  REALESRGAN_ERROR_CODES.WORKER_FAILED,
  REALESRGAN_ERROR_CODES.WORKER_SPAWN_FAILED,
  REALESRGAN_ERROR_CODES.WORKER_INIT_TIMEOUT,
  REALESRGAN_ERROR_CODES.SESSION_CREATE_FAILED,
];

describe('failure taxonomy', () => {
  it('codes are unique kebab slugs', () => {
    const codes = Object.values(REALESRGAN_ERROR_CODES);
    expect(new Set(codes).size).toBe(codes.length);
    for (const code of codes) expect(code).toMatch(/^[a-z0-9-]+$/);
  });

  it('formats the machine prefix ahead of human text', () => {
    expect(formatRealEsrganError('infer-retry', 'boom')).toBe('[RealESRGAN:infer-retry] boom');
  });

  it('fatal codes disable the runner on the first failure', async () => {
    for (const code of ['session-create-failed', 'worker-failed', 'worker-init-timeout', 'worker-spawn-failed'] as const) {
      const guard = new RealEsrganRunnerGuard({ maxTimeouts: 2 });
      const error = withRealEsrganCode(new Error('permanent failure'), code);
      await expect(guard.guard(async () => { throw error; })).rejects.toBe(error);
      expect(guard.dead, code).toBe(true);
      expect(REALESRGAN_FATAL_ERROR_CODES).toContain(code);
    }
  });

  it('transient codes use the retry budget before disabling the runner', async () => {
    for (const code of ['infer-retry', 'native-frame-failed', 'native-frame-timeout', 'native-handshake-timeout', 'worker-timeout'] as const) {
      const guard = new RealEsrganRunnerGuard({ maxTimeouts: 2 });
      const error = withRealEsrganCode(new Error('temporary failure'), code);
      await expect(guard.guard(async () => { throw error; })).rejects.toBe(error);
      expect(guard.dead, code).toBe(false);
      await expect(guard.guard(async () => { throw error; })).rejects.toBe(error);
      expect(guard.dead, code).toBe(true);
      expect(REALESRGAN_TRANSIENT_ERROR_CODES).toContain(code);
    }
  });

  it('fatal and transient sets do not overlap', () => {
    const fatal = new Set<string>(REALESRGAN_FATAL_ERROR_CODES);
    for (const code of REALESRGAN_TRANSIENT_ERROR_CODES) expect(fatal.has(code)).toBe(false);
  });
});
