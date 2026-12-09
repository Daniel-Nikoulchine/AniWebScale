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

let verboseEnabled = false;
let initialized = false;

export async function initDebugLogging(): Promise<void> {
  try {
    const data = await chrome.storage.local.get('verboseLogging');
    verboseEnabled = data.verboseLogging === true;
  } catch {
    verboseEnabled = false;
  }
  setEnabled(verboseEnabled);
  initialized = true;
}

export function setVerboseLogging(enabled: boolean): void {
  verboseEnabled = enabled;
  setEnabled(enabled);
  initialized = true;
}

export function debug(message: string, ...args: unknown[]): void {
  if (!initialized) {
    void initDebugLogging();
  }
  if (!verboseEnabled) return;
  log.info(`[AniWebScale] ${message}`, ...args);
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
