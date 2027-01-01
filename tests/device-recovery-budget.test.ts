import { describe, expect, it } from 'vitest';
import {
  DEVICE_RECOVERY_WINDOW_MS,
  DeviceRecoveryBudget,
  MAX_DEVICE_RECOVERIES,
} from '../src/shared/device-recovery-budget';

describe('device recovery budget', () => {
  it('refuses recoveries beyond the limit and allows them again once the window passed', () => {
    const budget = new DeviceRecoveryBudget();
    for (let attempt = 0; attempt < MAX_DEVICE_RECOVERIES; attempt += 1) {
      expect(budget.tryConsume(attempt)).toBe(true);
    }
    expect(budget.tryConsume(DEVICE_RECOVERY_WINDOW_MS - 1)).toBe(false);
    expect(budget.tryConsume(DEVICE_RECOVERY_WINDOW_MS)).toBe(true);
    expect(budget.tryConsume(DEVICE_RECOVERY_WINDOW_MS)).toBe(false);
  });
});
