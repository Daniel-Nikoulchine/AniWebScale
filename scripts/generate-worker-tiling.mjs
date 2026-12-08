#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const WORKER = join(repoRoot, 'src', 'worker', 'realesrgan-inference-worker.js');

const BLOCKS = [
  {
    name: 'tile geometry',
    source: join(repoRoot, 'src', 'shared', 'realesrgan-tile-geometry.ts'),
    srcBegin: "export const tileGeometryBegin = 'tile-geometry-begin';",
    srcEnd: "export const tileGeometryEnd = 'tile-geometry-end';",
    genBegin: "export const generatedTileGeometryBegin = 'generated-tile-geometry-begin';",
    genEnd: "export const generatedTileGeometryEnd = 'generated-tile-geometry-end';",
  },
  {
    name: 'ort shape pinning',
    source: join(repoRoot, 'src', 'shared', 'realesrgan-ort-shape-pinning.ts'),
    srcBegin: "export const ortShapePinningBegin = 'ort-shape-pinning-begin';",
    srcEnd: "export const ortShapePinningEnd = 'ort-shape-pinning-end';",
    genBegin: "export const generatedOrtShapePinningBegin = 'generated-ort-shape-pinning-begin';",
    genEnd: "export const generatedOrtShapePinningEnd = 'generated-ort-shape-pinning-end';",
  },
  {
    name: 'pixel helpers',
    source: join(repoRoot, 'src', 'shared', 'realesrgan-pixels.ts'),
    srcBegin: "export const pixelsBegin = 'pixels-begin';",
    srcEnd: "export const pixelsEnd = 'pixels-end';",
    genBegin: "export const generatedPixelsBegin = 'generated-pixels-begin';",
    genEnd: "export const generatedPixelsEnd = 'generated-pixels-end';",
  },
  {
    name: 'compose kernels',
    source: join(repoRoot, 'src', 'shared', 'realesrgan-compose-kernels.ts'),
    srcBegin: "export const composeKernelsBegin = 'compose-kernels-begin';",
    srcEnd: "export const composeKernelsEnd = 'compose-kernels-end';",
    genBegin: "export const generatedComposeKernelsBegin = 'generated-compose-kernels-begin';",
    genEnd: "export const generatedComposeKernelsEnd = 'generated-compose-kernels-end';",
  },
];

function extractMarked(text, begin, end, label) {
  const start = text.indexOf(begin);
  const stop = text.indexOf(end);
  if (start === -1 || stop === -1 || stop < start) {
    throw new Error(`generate-worker-tiling: markers missing in ${label}`);
  }
  return text.slice(start + begin.length, stop);
}

function formatDiagnostics(diagnostics) {
  return diagnostics
    .map(diagnostic => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'))
    .join('\n');
}

function collectTypeDeletions(sourceFile, text) {
  const deletions = [];
  const deleteRange = (start, end) => {
    if (end > start) deletions.push([start, end]);
  };
  const deleteTypeAnnotation = node => {
    if (!node.type || !ts.isTypeNode(node.type)) return false;
    let start = node.type.getStart(sourceFile);
    if (node.questionToken) {
      start = node.questionToken.getStart(sourceFile);
    } else {
      const floor = node.getStart(sourceFile);
      while (start > floor && (text[start - 1] === ' ' || text[start - 1] === '\t' || text[start - 1] === ':')) {
        start -= 1;
      }
    }
    deleteRange(start, node.type.end);
    return true;
  };
  const deleteTypeArguments = node => {
    if (!node.typeArguments || node.typeArguments.length === 0) return false;
    const open = text.indexOf('<', node.expression.end);
    const last = node.typeArguments[node.typeArguments.length - 1];
    const close = text.indexOf('>', last.end);
    if (open === -1 || close === -1) return false;
    deleteRange(open, close + 1);
    return true;
  };
  const visit = node => {
    if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) {
      deleteRange(node.getStart(sourceFile), node.end);
      return;
    }
    if (ts.isImportDeclaration(node) && node.importClause?.isTypeOnly) {
      deleteRange(node.getStart(sourceFile), node.end);
      return;
    }
    if (ts.isEnumDeclaration(node) || ts.isModuleDeclaration(node) || ts.isTypeAssertionExpression(node)) {
      throw new Error(`generate-worker-tiling: unsupported non-erasable syntax ${ts.SyntaxKind[node.kind]} in generated source`);
    }
    const skipped = new Set();
    if (deleteTypeAnnotation(node)) skipped.add(node.type);
    if ((ts.isCallExpression(node) || ts.isNewExpression(node)) && deleteTypeArguments(node)) {
      for (const typeArgument of node.typeArguments) skipped.add(typeArgument);
    }
    if (ts.isNonNullExpression(node)) {
      deleteRange(node.expression.end, node.end);
    }
    if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) {
      deleteRange(node.expression.end, node.end);
      skipped.add(node.type);
    }
    node.forEachChild(child => {
      if (!skipped.has(child)) visit(child);
    });
  };
  visit(sourceFile);
  return deletions;
}

function stripTypes(sourcePath) {
  const text = readFileSync(sourcePath, 'utf8');
  const sourceFile = ts.createSourceFile(sourcePath, text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  if (sourceFile.parseDiagnostics.length > 0) {
    throw new Error(`generate-worker-tiling: failed to parse ${sourcePath}:\n${formatDiagnostics(sourceFile.parseDiagnostics)}`);
  }
  const deletions = collectTypeDeletions(sourceFile, text);
  deletions.sort((a, b) => (b[0] - a[0]) || (b[1] - a[1]));
  let stripped = text;
  for (const [start, end] of deletions) {
    stripped = stripped.slice(0, start) + stripped.slice(end);
  }
  stripped = stripped
    .split('\n')
    .map(line => line.replace(/[ \t]+$/, ''))
    .join('\n');
  const jsFile = ts.createSourceFile(
    sourcePath.replace(/\.ts$/, '.js'),
    stripped,
    ts.ScriptTarget.ES2022,
    true,
    ts.ScriptKind.JS,
  );
  if (jsFile.parseDiagnostics.length > 0) {
    throw new Error(`generate-worker-tiling: erasable-syntax stripping of ${sourcePath} left invalid JS:\n${formatDiagnostics(jsFile.parseDiagnostics)}`);
  }
  return stripped;
}

function buildGeneratedInner(block) {
  const stripped = stripTypes(block.source);
  const body = extractMarked(stripped, block.srcBegin, block.srcEnd, block.source);
  return body.replace(/\n{3,}/g, '\n\n').replace(/^\n/, '').replace(/\s+$/, '');
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const worker = readFileSync(WORKER, 'utf8');
  let next = worker;
  let drifted = false;
  for (const block of BLOCKS) {
    const wantedInner = buildGeneratedInner(block);
    const wanted = [block.genBegin, wantedInner, block.genEnd].join('\n');
    let current;
    try {
      current = extractMarked(worker, block.genBegin, block.genEnd, `worker file (${block.name})`);
    } catch {
      current = null;
    }
    const fresh = current !== null && current.trim() === wantedInner.trim();
    if (args.has('--check')) {
      if (!fresh) {
        console.error(`generate-worker-tiling: worker copy of ${block.name} drifts from ${block.source} (run without --check to refresh)`);
        drifted = true;
      } else {
        console.log(`generate-worker-tiling: worker copy of ${block.name} matches the canonical source.`);
      }
      continue;
    }
    if (fresh && !args.has('--force')) {
      console.log(`generate-worker-tiling: worker copy of ${block.name} is fresh, nothing to do.`);
      continue;
    }
    if (current === null) {
      throw new Error(`generate-worker-tiling: generation markers missing in worker file (${block.name})`);
    }
    const start = next.indexOf(block.genBegin);
    const stop = next.indexOf(block.genEnd);
    next = next.slice(0, start) + wanted + next.slice(stop + block.genEnd.length);
    console.log(`generate-worker-tiling: worker copy of ${block.name} refreshed.`);
  }
  if (args.has('--check')) {
    if (drifted) process.exit(1);
    return;
  }
  writeFileSync(WORKER, next);
}

await main();
