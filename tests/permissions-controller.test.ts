// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPermissionController } from '../src/ui/options/permissions';

const mocks = vi.hoisted(() => ({
  grantedPatterns: [] as string[],
  consents: [] as Array<{ origin: string; allowed: boolean }>,
  revokePatterns: vi.fn(async (patterns: string[]) => {
    mocks.grantedPatterns = mocks.grantedPatterns.filter(pattern => !patterns.includes(pattern));
    return true;
  }),
  recordConsent: vi.fn(async (origin: string, allowed: boolean) => {
    const existing = mocks.consents.find(entry => entry.origin === origin);
    if (existing) existing.allowed = allowed;
    else mocks.consents.push({ origin, allowed });
  }),
  sendMessage: vi.fn(async (message: { type?: string; origin?: string }) => {
    if (message.type === 'NATIVE_RESET_CONSENT') {
      mocks.consents = message.origin
        ? mocks.consents.filter(entry => entry.origin !== message.origin)
        : [];
    }
    return { ok: true };
  }),
  requestPermissions: vi.fn(async () => true),
}));

vi.mock('../src/site-access', () => ({
  getGrantedSitePatterns: vi.fn(async () => [...mocks.grantedPatterns]),
  revokeSiteAccessPatterns: mocks.revokePatterns,
}));

vi.mock('../src/shared/native-consent', () => ({
  describeNativeConsents: vi.fn(async () => mocks.consents.map(entry => ({ ...entry }))),
  recordNativeConsent: mocks.recordConsent,
}));

function installDom(): void {
  document.body.innerHTML = [
    '<div id="website-sites"></div>',
    '<button id="clear-website-sites" type="button"></button>',
    '<div id="native-sites"></div>',
    '<button id="clear-native-sites" type="button"></button>',
    '<div id="undo-toast" hidden></div>',
  ].join('');
}

function removeButton(containerId: string, label: string): HTMLButtonElement {
  const container = document.getElementById(containerId) as HTMLDivElement;
  const button = [...container.querySelectorAll('button')]
    .find(candidate => candidate.textContent === label);
  if (!button) throw new Error(`no "${label}" button in #${containerId}`);
  return button;
}

beforeEach(() => {
  mocks.grantedPatterns = [];
  mocks.consents = [];
  mocks.revokePatterns.mockClear();
  mocks.recordConsent.mockClear();
  mocks.sendMessage.mockClear();
  mocks.requestPermissions.mockClear();
  vi.stubGlobal('chrome', {
    runtime: { sendMessage: mocks.sendMessage },
    permissions: { request: mocks.requestPermissions },
  });
  installDom();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('permission controller website list', () => {
  it('renders granted patterns and the empty state', async () => {
    const controller = createPermissionController(vi.fn());
    await controller.renderWebsitePermissions();
    expect(document.getElementById('website-sites')?.textContent).toContain('No websites can run AniWebScale yet.');

    mocks.grantedPatterns = ['https://example.com/*'];
    await controller.renderWebsitePermissions();
    const container = document.getElementById('website-sites') as HTMLDivElement;
    expect(container.textContent).toContain('https://example.com/*');
    expect(container.textContent).toContain('Allowed');
    expect((document.getElementById('clear-website-sites') as HTMLButtonElement).disabled).toBe(false);
  });

  it('revokes on remove and restores through the undo toast', async () => {
    mocks.grantedPatterns = ['https://example.com/*'];
    const controller = createPermissionController(vi.fn());
    await controller.renderWebsitePermissions();

    removeButton('website-sites', 'Remove').click();
    await vi.waitFor(() => expect(mocks.revokePatterns).toHaveBeenCalledWith(['https://example.com/*']));
    const toast = document.getElementById('undo-toast') as HTMLDivElement;
    await vi.waitFor(() => expect(toast.hasAttribute('hidden')).toBe(false));
    expect(mocks.grantedPatterns).toEqual([]);
    expect(toast.textContent).toContain('https://example.com/*');

    const undo = [...toast.querySelectorAll('button')].find(candidate => candidate.textContent === 'Undo');
    if (!undo) throw new Error('undo button missing');
    undo.click();
    await vi.waitFor(() => expect(mocks.requestPermissions).toHaveBeenCalledWith({ origins: ['https://example.com/*'] }));
    await vi.waitFor(() => expect(mocks.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'SITE_ACCESS_SYNC' }),
    ));
  });
});

describe('permission controller native list', () => {
  it('renders consent states, removes one entry, and undo restores it', async () => {
    mocks.consents = [
      { origin: 'https://a.example', allowed: true },
      { origin: 'https://b.example', allowed: false },
    ];
    const controller = createPermissionController(vi.fn());
    await controller.renderNativePermissions();
    const container = document.getElementById('native-sites') as HTMLDivElement;
    expect(container.textContent).toContain('https://a.example');
    expect(container.textContent).toContain('Blocked');

    removeButton('native-sites', 'Remove').click();
    await vi.waitFor(() => expect(mocks.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'NATIVE_RESET_CONSENT', origin: 'https://a.example' }),
    ));
    const toast = document.getElementById('undo-toast') as HTMLDivElement;
    await vi.waitFor(() => expect(toast.hasAttribute('hidden')).toBe(false));
    expect(mocks.consents).toEqual([{ origin: 'https://b.example', allowed: false }]);

    const undo = [...toast.querySelectorAll('button')].find(candidate => candidate.textContent === 'Undo');
    if (!undo) throw new Error('undo button missing');
    undo.click();
    await vi.waitFor(() => expect(mocks.recordConsent).toHaveBeenCalledWith('https://a.example', true));
  });
});
