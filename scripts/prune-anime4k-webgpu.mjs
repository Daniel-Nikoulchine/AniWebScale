import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { createHash } from 'node:crypto';
import { parse } from 'acorn';
import { CONV2D_MODULE, DEPTH_TO_SPACE_MODULE, OVERLAY_MODULE } from './anime4k-fused-core.mjs';
import { minifyWGSL } from './wgsl-minify.mjs';

const sourcePath = path.resolve('node_modules/anime4k-webgpu/lib/index.js');
const outputDirectory = path.resolve('.generated/anime4k-webgpu');
const lockPath = path.join(outputDirectory, '.source-hash');
const checkOnly = process.argv.includes('--check');

const bundles = {
  core: ['Conv2d', 'DepthToSpace', 'Overlay'],
  common: ['ClampHighlights'],
  'quality-m': ['CNNM', 'CNNSoftM', 'CNNx2M'],
  'quality-m-cnn': ['CNNM'],
  'quality-m-soft': ['CNNSoftM'],
  'quality-m-x2': ['CNNx2M'],
  'cnn-vl': ['CNNVL'],
  'cnn-soft-vl': ['CNNSoftVL'],
  'cnnx2-vl': ['CNNx2VL'],
  'denoise-cnnx2-vl': ['DenoiseCNNx2VL'],
  'cnn-ul': ['CNNUL'],
  'cnnx2-ul': ['CNNx2UL'],
};

function sourceHash() {
  const hash = createHash('sha256');
  for (const file of [
    sourcePath,
    path.resolve('scripts/prune-anime4k-webgpu.mjs'),
    path.resolve('scripts/anime4k-fused-core.mjs'),
    path.resolve('scripts/wgsl-minify.mjs'),
  ]) {
    hash.update(file);
    hash.update('\0');
    hash.update(fs.readFileSync(file));
    hash.update('\0');
  }
  return hash.digest('hex');
}

function outputHash() {
  const hash = createHash('sha256');
  for (const name of Object.keys(bundles)) {
    hash.update(fs.readFileSync(path.join(outputDirectory, `${name}.js`)));
    hash.update('\0');
  }
  return hash.digest('hex');
}

function cachedHash() {
  try {
    return fs.readFileSync(lockPath, 'utf8').trim();
  } catch {
    return null;
  }
}

function allOutputsExist() {
  return Object.keys(bundles).every(name => fs.existsSync(path.join(outputDirectory, `${name}.js`)));
}

const currentHash = sourceHash();
if (!checkOnly && allOutputsExist() && cachedHash() === `${currentHash} ${outputHash()}`) {
  console.log('anime4k-webgpu: cached vendor bundles are current, skipped.');
  for (const stale of ['quality-vl', 'quality-ul']) {
    const stalePath = path.join(outputDirectory, `${stale}.js`);
    if (fs.existsSync(stalePath)) fs.rmSync(stalePath);
  }
  process.exit(0);
}

const source = fs.readFileSync(sourcePath, 'utf8');
const ast = parse(source, { ecmaVersion: 'latest' });
const objectExpressions = [];

function visit(node) {
  if (!node || typeof node !== 'object') return;
  if (node.type === 'ObjectExpression') objectExpressions.push(node);

  for (const [key, value] of Object.entries(node)) {
    if (key === 'start' || key === 'end' || key === 'loc') continue;
    if (Array.isArray(value)) {
      value.forEach(child => visit(child));
    } else if (value && typeof value === 'object' && value.type) {
      visit(value);
    }
  }
}

visit(ast);

function locateModuleObject() {
  const bootstrap = /"use strict";\s*var\s+[A-Za-z_$][\w$]*\s*=\s*/.exec(source);
  if (bootstrap) {
    const objectStart = bootstrap.index + bootstrap[0].length;
    if (source[objectStart] === '{') {
      const anchored = objectExpressions.find(node => node.start === objectStart);
      if (anchored) return anchored;
    }
  }
  return objectExpressions
    .filter(node => node.properties.length > 100)
    .sort((left, right) => right.properties.length - left.properties.length)[0];
}

const moduleObject = locateModuleObject();

if (!moduleObject) throw new Error('Could not locate the anime4k-webgpu module table.');

const moduleSources = new Map(moduleObject.properties.map(property => {
  const id = String(property.key.value ?? property.key.name);
  return [id, source.slice(property.start, property.end)];
}));

const dependencies = new Map();
for (const [id, code] of moduleSources) {
  const referenced = new Set();
  for (const match of code.matchAll(/\bt\((\d+)\)/g)) referenced.add(match[1]);
  dependencies.set(id, referenced);
}

function findExportModule(exportName) {
  const escaped = exportName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const assignment = new RegExp(`\\be\\.${escaped}(?:=|\\b)`);
  const harmonyExport = new RegExp(`\\b${escaped}:\\(\\)=>`);
  const candidates = [...moduleSources.entries()]
    .filter(([, code]) => assignment.test(code) || harmonyExport.test(code));
  if (candidates.length !== 1) {
    throw new Error(`Expected one module exporting ${exportName}, found ${candidates.length}.`);
  }
  return candidates[0][0];
}

const coreReplacementSources = new Map([
  [findExportModule('Conv2d'), CONV2D_MODULE],
  [findExportModule('DepthToSpace'), DEPTH_TO_SPACE_MODULE],
  [findExportModule('Overlay'), OVERLAY_MODULE],
]);

function renderBundle(exportNames) {
  const syntheticEntryId = '999999';
  const exportModules = Object.fromEntries(
    exportNames.map(exportName => [exportName, findExportModule(exportName)]),
  );
  const exportGetters = exportNames
    .map(exportName => `${exportName}:()=>t(${exportModules[exportName]}).${exportName}`)
    .join(',');
  const syntheticEntry = `${syntheticEntryId}:(r,e,t)=>{t.r(e),t.d(e,{${exportGetters}})}`;
  const bundleSources = new Map(moduleSources);
  for (const [moduleId, replacement] of coreReplacementSources) bundleSources.set(moduleId, moduleId + ':' + replacement);
  bundleSources.set(syntheticEntryId, syntheticEntry);

  const bundleDependencies = new Map(dependencies);
  bundleDependencies.set(
    syntheticEntryId,
    new Set(Object.values(exportModules)),
  );

  const reachable = new Set();
  const pending = [syntheticEntryId];
  while (pending.length > 0) {
    const id = pending.pop();
    if (reachable.has(id)) continue;
    if (!bundleSources.has(id)) throw new Error(`Missing referenced anime4k-webgpu module ${id}.`);
    reachable.add(id);
    bundleDependencies.get(id).forEach(dependency => pending.push(dependency));
  }

  const retainedModules = [
    ...moduleObject.properties
      .map(property => String(property.key.value ?? property.key.name))
      .filter(id => reachable.has(id))
      .map(id => bundleSources.get(id)),
    syntheticEntry,
  ];
  const originalRuntime = source.slice(moduleObject.end);
  const entryCalls = [...originalRuntime.matchAll(/\bt\((\d+)\)/g)];
  const entryCall = entryCalls.at(-1);
  if (!entryCall || entryCall.index === undefined) {
    throw new Error('Could not locate the anime4k-webgpu entry module.');
  }
  const runtime = originalRuntime.slice(0, entryCall.index)
    + `t(${syntheticEntryId})`
    + originalRuntime.slice(entryCall.index + entryCall[0].length);

  const generated = minifyShaderLiterals(
    source.slice(0, moduleObject.start)
    + `{${retainedModules.join(',')}}`
    + runtime,
  );
  if (/GANx3L|GANx4UUL|GANUUL/.test(generated)) {
    throw new Error('A split anime4k-webgpu bundle still contains a legacy GAN implementation.');
  }
  return { generated, retainedCount: retainedModules.length };
}

function minifyShaderLiterals(code) {
  const tree = parse(code, { ecmaVersion: 'latest' });
  const replacements = [];
  const visitNode = node => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'Literal' && typeof node.value === 'string'
        && /@(?:group|compute|fragment|vertex)\b/.test(node.value)) {
      const minified = minifyWGSL(node.value);
      if (minified !== node.value) {
        replacements.push({ start: node.start, end: node.end, text: JSON.stringify(minified) });
      }
      return;
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === 'start' || key === 'end' || key === 'loc') continue;
      if (Array.isArray(value)) value.forEach(visitNode);
      else if (value && typeof value === 'object' && value.type) visitNode(value);
    }
  };
  visitNode(tree);
  if (replacements.length === 0) return code;
  let output = '';
  let cursor = 0;
  for (const replacement of replacements.sort((left, right) => left.start - right.start)) {
    output += code.slice(cursor, replacement.start) + replacement.text;
    cursor = replacement.end;
  }
  return output + code.slice(cursor);
}

let changed = false;
for (const [bundleName, exportNames] of Object.entries(bundles)) {
  const outputPath = path.join(outputDirectory, `${bundleName}.js`);
  const { generated, retainedCount } = renderBundle(exportNames);
  const current = fs.existsSync(outputPath) ? fs.readFileSync(outputPath, 'utf8') : null;
  if (current !== generated) {
    if (checkOnly && current === null) {
      console.warn(`anime4k-webgpu/${bundleName}: git-ignored build output not present in this checkout, skipping freshness check.`);
    } else if (checkOnly) {
      throw new Error(`The ${bundleName} anime4k-webgpu bundle is out of date. Run npm run generate:anime4k-vendor.`);
    } else {
      fs.mkdirSync(outputDirectory, { recursive: true });
      fs.writeFileSync(outputPath, generated);
      changed = true;
    }
  }
  console.log(`anime4k-webgpu/${bundleName}: retained ${retainedCount} modules (${generated.length} bytes)`);
}

const legacyOutputPath = path.join(outputDirectory, 'index.js');
if (!checkOnly && fs.existsSync(legacyOutputPath)) fs.rmSync(legacyOutputPath);
for (const stale of ['quality-vl', 'quality-ul']) {
  const stalePath = path.join(outputDirectory, `${stale}.js`);
  if (!checkOnly && fs.existsSync(stalePath)) fs.rmSync(stalePath);
}
if (!checkOnly) {
  fs.mkdirSync(outputDirectory, { recursive: true });
  fs.writeFileSync(lockPath, `${currentHash} ${outputHash()}\n`);
}
if (!checkOnly && changed) console.log('anime4k-webgpu: split vendor bundles updated');
