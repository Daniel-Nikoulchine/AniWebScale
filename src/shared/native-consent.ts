import { createAsyncSerializer } from './async-serializer';
import { parseNativeConsentResponse } from './runtime-messages';
import { nativeConsentRequestMessage } from './runtime-messages';
import { log } from '../utils/logger';

const CONSENT_STORAGE_KEY = 'anime4kNativeConsentByOrigin';

export function nativeConsentPrompt(origin: string): string {
  return `Allow AniWebScale to capture this browser tab with the local Windows renderer for ${origin}?\n\n`
    + 'DRM playback requires browser hardware acceleration to be disabled and the browser restarted. '
    + 'Otherwise protected video may appear black. The renderer only receives composited pixels and does not bypass DRM.';
}

export async function describeNativeConsents(): Promise<Array<{ origin: string; allowed: boolean }>> {
  const consentByOrigin = await loadConsents();
  return Object.entries(consentByOrigin)
    .map(([origin, allowed]) => ({ origin, allowed }))
    .sort((left, right) => left.origin.localeCompare(right.origin));
}

export async function recordNativeConsent(origin: string, allowed: boolean): Promise<void> {
  await serializeConsentWrite(async () => {
    const consentByOrigin = await loadConsents();
    consentByOrigin[origin] = allowed;
    await chrome.storage.local.set({ [CONSENT_STORAGE_KEY]: consentByOrigin });
  });
}

export async function resetNativeConsent(origin?: string): Promise<void> {
  await serializeConsentWrite(async () => {
    if (origin === undefined) {
      await chrome.storage.local.remove(CONSENT_STORAGE_KEY);
      return;
    }
    const consentByOrigin = await loadConsents();
    if (!(origin in consentByOrigin)) return;
    delete consentByOrigin[origin];
    await chrome.storage.local.set({ [CONSENT_STORAGE_KEY]: consentByOrigin });
  });
}

export async function requestNativeConsent(
  origin: string,
  ask: (message: unknown) => Promise<unknown>,
): Promise<boolean> {
  const consentByOrigin = await loadConsents();
  if (typeof consentByOrigin[origin] === 'boolean') {
    return consentByOrigin[origin];
  }

  let response: unknown;
  try {
    response = await ask(nativeConsentRequestMessage(origin));
  } catch (error) {
    log.warn('[NativeConsent] Could not show the native fallback consent.', error);
    return false;
  }

  const allowed = parseNativeConsentResponse(response);
  if (allowed === null) return false;
  await recordNativeConsent(origin, allowed);
  return allowed;
}

async function loadConsents(): Promise<Record<string, boolean>> {
  const stored = await chrome.storage.local.get(CONSENT_STORAGE_KEY);
  const value = stored[CONSENT_STORAGE_KEY];
  if (!value || typeof value !== 'object') return {};
  const clean: Record<string, boolean> = {};
  for (const [origin, allowed] of Object.entries(value)) {
    if (typeof allowed === 'boolean') clean[origin] = allowed;
  }
  return clean;
}

const serializeConsentWrite = createAsyncSerializer();
