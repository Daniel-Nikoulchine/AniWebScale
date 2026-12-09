import { createHash } from 'node:crypto';
import { readFile, readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { REQUIRED_LAZY_CHUNKS } from './chunk-names.mjs';

const MAX_LAZY_CHUNK_BYTES = 750 * 1024;
const MAX_WASM_BYTES = 30 * 1024 * 1024;
const MAX_TOTAL_BYTES = 40 * 1024 * 1024;

async function collectFiles(directory) {
  const files = [];
  const entries = (await readdir(directory, { withFileTypes: true }))
    .sort((left, right) => left.name.localeCompare(right.name));
  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...await collectFiles(fullPath));
    } else if (entry.isFile()) {
      files.push(fullPath);
    }
  }
  return files;
}

function baselineKey(file) {
  const numericChunk = file.match(/^(.*\/chunks\/)\d+\.js$/);
  if (numericChunk) {
    return `${numericChunk[1]}(numbered)`;
  }
  return file.replace(/[0-9a-f]{16,}/g, 'hash');
}

function aggregateSizes(sizes) {
  const aggregated = {};
  for (const [file, size] of Object.entries(sizes)) {
    if (typeof size !== 'number') {
      continue;
    }
    const key = baselineKey(file);
    aggregated[key] = (aggregated[key] ?? 0) + size;
  }
  return aggregated;
}

let baselinePath = null;
let writeBaselinePath = null;
const buildDirectories = [];
const argv = process.argv.slice(2);
for (let index = 0; index < argv.length; index += 1) {
  const argument = argv[index];
  if (argument === '--baseline' || argument === '--write-baseline') {
    if (index + 1 >= argv.length) {
      throw new Error(`${argument} requires a path argument.`);
    }
    index += 1;
    if (argument === '--baseline') {
      baselinePath = argv[index];
    } else {
      writeBaselinePath = argv[index];
    }
  } else if (argument.startsWith('--')) {
    throw new Error(`Unknown argument ${argument}.`);
  } else {
    buildDirectories.push(argument);
  }
}
if (baselinePath && writeBaselinePath) {
  throw new Error('Use only one of --baseline and --write-baseline.');
}
const directories = buildDirectories.length > 0
  ? buildDirectories
  : ['dist-chrome', 'dist-firefox'];
const currentSizes = {};

for (const buildDirectory of directories) {
  const rootDirectory = path.resolve(buildDirectory);
  const chunkDirectory = path.resolve(buildDirectory, 'chunks');
  const files = await readdir(chunkDirectory);
  for (const required of REQUIRED_LAZY_CHUNKS) {
    if (!files.includes(required)) {
      throw new Error(`${buildDirectory}: expected lazy renderer chunk ${required} is missing.`);
    }
  }

  let largest = { name: '', size: 0 };
  for (const filename of files.filter(candidate => candidate.endsWith('.js'))) {
    const { size } = await stat(path.join(chunkDirectory, filename));
    if (size > largest.size) largest = { name: filename, size };
    if (size > MAX_LAZY_CHUNK_BYTES) {
      throw new Error(
        `${buildDirectory}: ${filename} is ${size} bytes; lazy chunks are limited to ${MAX_LAZY_CHUNK_BYTES}.`,
      );
    }
  }
  console.log(`${buildDirectory}: largest lazy chunk ${largest.name} is ${largest.size} bytes (budget passed).`);

  for (const extraDirectory of [rootDirectory, path.join(rootDirectory, 'ort')]) {
    const extraFiles = await readdir(extraDirectory).catch(() => []);
    for (const filename of extraFiles.filter(candidate => candidate.endsWith('.mjs'))) {
      const { size } = await stat(path.join(extraDirectory, filename));
      if (size > MAX_LAZY_CHUNK_BYTES) {
        throw new Error(
          `${buildDirectory}: ${filename} is ${size} bytes; loose module scripts are limited to ${MAX_LAZY_CHUNK_BYTES}.`,
        );
      }
    }
  }

  let totalBytes = 0;
  let largestWasm = { name: '', size: 0 };
  const contentByHash = new Map();
  for (const fullPath of await collectFiles(rootDirectory)) {
    const { size } = await stat(fullPath);
    totalBytes += size;
    const relativePath = path.relative(rootDirectory, fullPath).split(path.sep).join('/');
    currentSizes[path.relative(process.cwd(), fullPath).split(path.sep).join('/')] = size;
    if (fullPath.endsWith('.wasm')) {
      if (size > largestWasm.size) largestWasm = { name: relativePath, size };
      if (size > MAX_WASM_BYTES) {
        throw new Error(
          `${buildDirectory}: ${relativePath} is ${size} bytes; wasm files are limited to ${MAX_WASM_BYTES}.`,
        );
      }
    }
    if (fullPath.endsWith('.wasm') || fullPath.endsWith('.mjs') || fullPath.endsWith('.js')) {
      const hash = createHash('sha256').update(await readFile(fullPath)).digest('hex');
      const existing = contentByHash.get(hash);
      if (existing) {
        throw new Error(
          `${buildDirectory}: ${relativePath} duplicates the content of ${existing} (sha256 ${hash}); duplicate shipped binaries are not allowed.`,
        );
      }
      contentByHash.set(hash, relativePath);
    }
  }
  if (totalBytes > MAX_TOTAL_BYTES) {
    throw new Error(
      `${buildDirectory}: total size is ${totalBytes} bytes; bundles are limited to ${MAX_TOTAL_BYTES}.`,
    );
  }
  console.log(`${buildDirectory}: largest wasm ${largestWasm.name} is ${largestWasm.size} bytes (budget passed).`);
  console.log(`${buildDirectory}: total size is ${totalBytes} bytes (budget passed).`);
}

if (writeBaselinePath) {
  const aggregatedSizes = aggregateSizes(currentSizes);
  const sortedSizes = {};
  for (const file of Object.keys(aggregatedSizes).sort()) {
    sortedSizes[file] = aggregatedSizes[file];
  }
  await writeFile(writeBaselinePath, `${JSON.stringify(sortedSizes, null, 2)}\n`);
  console.log(`Wrote bundle baseline to ${writeBaselinePath}.`);
} else if (baselinePath) {
  const rawBaselineSizes = JSON.parse(await readFile(baselinePath, 'utf8'));
  const violations = [];
  for (const file of Object.keys(rawBaselineSizes)) {
    if (typeof rawBaselineSizes[file] !== 'number') {
      violations.push(`${file}: baseline size is not a number.`);
    }
  }
  const baselineSizes = aggregateSizes(rawBaselineSizes);
  const currentAggregated = aggregateSizes(currentSizes);
  for (const file of Object.keys(currentAggregated).sort()) {
    const newSize = currentAggregated[file];
    if (!Object.hasOwn(baselineSizes, file)) {
      violations.push(`${file}: not in baseline, old size is missing, new size is ${newSize} bytes.`);
    } else if (newSize * 100 > baselineSizes[file] * 105) {
      violations.push(`${file}: grew from ${baselineSizes[file]} bytes to ${newSize} bytes, exceeding the 5 percent baseline limit.`);
    }
  }
  if (violations.length > 0) {
    throw new Error(`Bundle sizes exceed the baseline in ${baselinePath}:\n${violations.join('\n')}`);
  }
  console.log(`Bundle sizes match the baseline in ${baselinePath} (baseline passed).`);
}
