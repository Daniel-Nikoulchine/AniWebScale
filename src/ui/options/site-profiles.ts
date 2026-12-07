import { listSiteProfiles, removeSiteSettings, clearSiteProfiles } from '../../utils/site-settings';
import { notifySettingsApplied } from '../../utils/apply-settings';
import { renderPermissionList } from '../permission-list';
import { message } from '../i18n';

export function createSiteProfilesController(showStatus: (text: string) => void): () => Promise<void> {
  let revision = 0;
  async function notify(): Promise<void> {
    const result = await notifySettingsApplied();
    showStatus(result === 'applied'
      ? message('siteProfileRemoved', 'Website profile removed. Global defaults apply.')
      : message('settingsSavedNotApplied', 'Settings saved, but could not be applied.'));
  }
  return async function renderSiteProfiles(): Promise<void> {
    const current = ++revision;
    const entries = (await listSiteProfiles()).map(profile => ({
      id: profile.origin, state: `${profile.settings.mode ?? ''} / ${profile.settings.quality ?? ''}`,
      stateClass: 'allowed',
    }));
    if (current !== revision) return;
    renderPermissionList({
      container: document.getElementById('site-profiles') as HTMLElement,
      clearButton: document.getElementById('clear-site-profiles') as HTMLButtonElement,
      entries, emptyMessage: message('noSiteProfiles', 'No website profiles saved.'),
      removeLabel: message('remove', 'Remove'),
      onRemove: async entry => {
        await removeSiteSettings(entry.id);
        await notify();
        await renderSiteProfiles();
      },
      onClear: async () => {
        await clearSiteProfiles();
        await notify();
        await renderSiteProfiles();
      },
      onError: () => showStatus(message('siteProfileChangeFailed', 'Could not change website profiles. Try again.')),
    });
  };
}
