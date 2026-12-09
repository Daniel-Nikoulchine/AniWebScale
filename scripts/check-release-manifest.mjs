import { readFile } from 'node:fs/promises';
import path from 'node:path';

const EXPECTED_PERMISSIONS = ['activeTab', 'scripting', 'storage', 'webNavigation'];

const directories = process.argv.slice(2).length > 0
  ? process.argv.slice(2)
  : ['dist-chrome', 'dist-firefox'];

function fail(directory, message) {
  throw new Error(`${directory}: ${message}`);
}

for (const directory of directories) {
  const manifestPath = path.resolve(directory, 'manifest.json');
  let manifest;
  try {
    manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  } catch {
    fail(directory, `manifest.json is missing or invalid at ${manifestPath}; build the extension first.`);
  }
  const permissions = [...(manifest.permissions ?? [])].sort();
  if (JSON.stringify(permissions) !== JSON.stringify(EXPECTED_PERMISSIONS)) {
    fail(directory, `permissions are ${JSON.stringify(permissions)}, expected ${JSON.stringify(EXPECTED_PERMISSIONS)}.`);
  }
  if (!(manifest.optional_permissions ?? []).includes('nativeMessaging')) {
    fail(directory, 'nativeMessaging must be an optional permission, not a startup permission.');
  }
  if ('host_permissions' in manifest) {
    fail(directory, 'host_permissions must not ship in a release build (E2E build leaked into the bundle?).');
  }
  if ('content_scripts' in manifest) {
    fail(directory, 'static content_scripts must not ship in a release build (E2E build leaked into the bundle?).');
  }
  const warResources = (manifest.web_accessible_resources ?? []).flatMap(entry => entry.resources ?? []);
  if (warResources.includes('models/realcugan/*')) {
    fail(directory, 'stale web_accessible_resources entry "models/realcugan/*" must not ship.');
  }
  const isFirefox = directory.includes('firefox');
  if (isFirefox) {
    const gecko = manifest.browser_specific_settings?.gecko;
    if (!gecko?.strict_min_version) {
      fail(directory, 'browser_specific_settings.gecko.strict_min_version is required.');
    }
    const required = gecko?.data_collection_permissions?.required;
    if (JSON.stringify(required) !== JSON.stringify(['none'])) {
      fail(directory, `data_collection_permissions.required must be ["none"] (this extension collects no personal data), got ${JSON.stringify(required)}.`);
    }
  } else if (!manifest.background?.service_worker) {
    fail(directory, 'Chrome release manifest must declare background.service_worker.');
  }
  console.log(`${directory}: release manifest shape OK.`);
}
