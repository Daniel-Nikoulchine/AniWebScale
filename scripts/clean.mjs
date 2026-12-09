import { readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const targets = ['dist-chrome', 'dist-firefox', 'coverage', '.tmp', 'artifacts', 'build-artifacts', 'web-ext-artifacts'];

for (const target of targets) {
  await rm(path.join(root, target), { recursive: true, force: true });
  console.log(`removed ${target}`);
}

const nativeEntries = await readdir(path.join(root, 'native'), { withFileTypes: true }).catch(() => []);
for (const entry of nativeEntries) {
  if (entry.isDirectory() && /^build(-.+)?$/.test(entry.name)) {
    await rm(path.join(root, 'native', entry.name), { recursive: true, force: true });
    console.log(`removed native/${entry.name}`);
  }
}
