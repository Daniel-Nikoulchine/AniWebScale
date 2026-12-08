import { initializePageSession } from './core/page-session';

const CONTENT_INSTANCE_KEY = '__anime4kContentInstalledV1';
const contentGlobal = globalThis as typeof globalThis & { [CONTENT_INSTANCE_KEY]?: boolean };

if (!contentGlobal[CONTENT_INSTANCE_KEY]) {
  contentGlobal[CONTENT_INSTANCE_KEY] = true;
  initializePageSession();
}
