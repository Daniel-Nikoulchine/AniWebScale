import { log, setEnabled } from './logger';

const PREFIX = '[AniWebScale]';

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
  log.info(`${PREFIX} ${message}`, ...args);
}
