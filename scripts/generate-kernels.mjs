import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pinsPath = join(root, 'scripts', 'generated-kernels.pins.json');
const targets = ['src/shared/generated-kernels.ts', 'src/shared/generated-soft-output.ts'];

async function hashOf(relativePath) {
  const content = await readFile(join(root, relativePath));
  return createHash('sha256').update(content).digest('hex');
}

if (process.argv.includes('--update')) {
  const pins = {};
  for (const relativePath of targets) {
    pins[relativePath] = await hashOf(relativePath);
  }
  await writeFile(pinsPath, `${JSON.stringify(pins, null, 2)}\n`);
  console.log(`generate-kernels: pinned ${targets.length} generated snapshots.`);
} else {
  const pins = JSON.parse(await readFile(pinsPath, 'utf8'));
  let failures = 0;
  for (const relativePath of targets) {
    const actual = await hashOf(relativePath);
    if (actual !== pins[relativePath]) {
      failures += 1;
      console.error(
        `generate-kernels: FAIL ${relativePath} sha256 ${actual} != pinned ${pins[relativePath]}. `
        + 'If this change is intentional, run: node scripts/generate-kernels.mjs --update',
      );
    }
  }
  if (failures > 0) process.exit(1);
  console.log(`generate-kernels: ${targets.length} generated snapshots match their pins.`);
}
