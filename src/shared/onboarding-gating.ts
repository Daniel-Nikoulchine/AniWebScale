export const SITE_ACCESS_ACKNOWLEDGED_KEY = 'siteAccessModelAcknowledged';

export function shouldReopenOnboarding(
  stored: Record<string, unknown>,
): boolean {
  return stored.hasCompletedOnboarding !== true
    || stored[SITE_ACCESS_ACKNOWLEDGED_KEY] !== true;
}
