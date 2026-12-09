import { createHash } from 'node:crypto';
import { readFile, readdir, stat } from 'node:fs/promises';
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

const buildDirectories = process.argv.slice(2).length > 0
  ? process.argv.slice(2)
  : ['dist-chrome', 'dist-firefox'];

for (const buildDirectory of buildDirectories) {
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
