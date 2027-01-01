export const MAX_DEVICE_RECOVERIES = 3;
export const DEVICE_RECOVERY_WINDOW_MS = 60_000;

export class DeviceRecoveryBudget {
  private recoveries: number[] = [];

  public tryConsume(now: number): boolean {
    this.recoveries = this.recoveries.filter(at => now - at < DEVICE_RECOVERY_WINDOW_MS);
    if (this.recoveries.length >= MAX_DEVICE_RECOVERIES) return false;
    this.recoveries.push(now);
    return true;
  }
}
