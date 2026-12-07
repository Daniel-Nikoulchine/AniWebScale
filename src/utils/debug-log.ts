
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
  initialized = true;
}

export function setVerboseLogging(enabled: boolean): void {
  verboseEnabled = enabled;
  initialized = true;
}

export function debug(message: string, ...args: unknown[]): void {
  if (!initialized) {
    void initDebugLogging();
  }
  if (!verboseEnabled) return;
  console.log(`${PREFIX} ${message}`, ...args);
}
