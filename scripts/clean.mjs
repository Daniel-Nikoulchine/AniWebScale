import { readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const targets = ['dist-chrome', 'dist-firefox', 'coverage', '.tmp', 'build-artifacts', 'web-ext-artifacts'];
const trackedArtifacts = new Set([
  'native-rx6750xt-benchmark.json',
  'ncnn-vulkan-rx6750xt-benchmark.json',
  'shader-golden-report.json',
]);

for (const target of targets) {
  await rm(path.join(root, target), { recursive: true, force: true });
  console.log(`removed ${target}`);
}

const artifactEntries = await readdir(path.join(root, 'artifacts'), { withFileTypes: true }).catch(() => []);
for (const entry of artifactEntries) {
  if (!trackedArtifacts.has(entry.name)) {
    await rm(path.join(root, 'artifacts', entry.name), { recursive: true, force: true });
    console.log(`removed artifacts/${entry.name}`);
  }
}

const nativeEntries = await readdir(path.join(root, 'native'), { withFileTypes: true }).catch(() => []);
for (const entry of nativeEntries) {
  if (entry.isDirectory() && /^build(-.+)?$/.test(entry.name)) {
    await rm(path.join(root, 'native', entry.name), { recursive: true, force: true });
    console.log(`removed native/${entry.name}`);
  }
}
