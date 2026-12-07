import { readFile, writeFile } from 'node:fs/promises';

const check = process.argv.includes('--check');
for (const locale of ['en', 'de']) {
  const sourceUrl = new URL(`../public/_locales/${locale}/messages.json`, import.meta.url);
  const targetUrl = new URL(`../website/public/locales/${locale}.json`, import.meta.url);
  const source = JSON.parse(await readFile(sourceUrl, 'utf8'));
  const target = JSON.parse(await readFile(targetUrl, 'utf8'));
  const changed = Object.entries(source).some(([key, value]) => JSON.stringify(target[key]) !== JSON.stringify(value));
  if (!changed) continue;
  if (check) throw new Error(`${locale}: website catalog differs from extension; run node scripts/sync-extension-locales.mjs`);
  await writeFile(targetUrl, `${JSON.stringify({ ...target, ...source }, null, 2)}\n`);
}
console.log(check ? 'Extension and website translations match.' : 'Website translations updated.');
