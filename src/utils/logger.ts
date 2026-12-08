type LogLevel = 'debug' | 'info' | 'warn' | 'error';

let explicitlyEnabled = false;

function isEnabled(): boolean {
  return explicitlyEnabled || (typeof __ANIME4K_E2E__ !== 'undefined' && __ANIME4K_E2E__);
}

export function setEnabled(enabled: boolean): void {
  explicitlyEnabled = enabled;
}

function emit(level: LogLevel, args: unknown[]): void {
  if ((level === 'debug' || level === 'info') && !isEnabled()) return;
  globalThis.console[level](...args);
}

export const log = {
  debug(...args: unknown[]): void {
    emit('debug', args);
  },
  info(...args: unknown[]): void {
    emit('info', args);
  },
  warn(...args: unknown[]): void {
    emit('warn', args);
  },
  error(...args: unknown[]): void {
    emit('error', args);
  },
};
