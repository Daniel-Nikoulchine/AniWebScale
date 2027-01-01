import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const modelPath = path.join(repositoryRoot, 'models', 'realesrgan', 'RealESR-AnimeVideo-v3_x4.onnx');
const weightsPath = path.join(repositoryRoot, 'models', 'realesrgan', 'realesrgan-wgsl-weights.bin');
const metadataPath = path.join(repositoryRoot, 'src', 'shared', 'generated-wgsl-sr.ts');
const WEIGHTS_MAGIC = Buffer.from('WGSR', 'ascii');

function fail(message) {
  throw new Error(`export-realesrgan-wgsl: ${message}`);
}

function readVarint(buffer, offset) {
  let value = 0;
  let shift = 0;
  let pos = offset;
  for (;;) {
    if (pos >= buffer.length) fail('truncated varint');
    const byte = buffer[pos];
    pos += 1;
    value += (byte & 0x7f) * (2 ** shift);
    if ((byte & 0x80) === 0) return [value, pos];
    shift += 7;
    if (shift > 56) fail('varint too long');
  }
}

function parseFields(buffer, start = 0, end = buffer.length) {
  const fields = new Map();
  let pos = start;
  while (pos < end) {
    let tag;
    [tag, pos] = readVarint(buffer, pos);
    const field = Math.floor(tag / 8);
    const wire = tag % 8;
    let value;
    if (wire === 0) {
      [value, pos] = readVarint(buffer, pos);
    } else if (wire === 2) {
      let length;
      [length, pos] = readVarint(buffer, pos);
      value = buffer.subarray(pos, pos + length);
      pos += length;
    } else if (wire === 5) {
      value = buffer.subarray(pos, pos + 4);
      pos += 4;
    } else if (wire === 1) {
      value = buffer.subarray(pos, pos + 8);
      pos += 8;
    } else {
      fail(`unsupported wire type ${wire}`);
    }
    if (!fields.has(field)) fields.set(field, []);
    fields.get(field).push(value);
  }
  return fields;
}

function packedVarints(bytes) {
  const values = [];
  let pos = 0;
  while (pos < bytes.length) {
    let value;
    [value, pos] = readVarint(bytes, pos);
    values.push(value);
  }
  return values;
}

function fieldValues(fields, number) {
  return fields.get(number) ?? [];
}

function firstBytes(fields, number) {
  const values = fieldValues(fields, number);
  for (const value of values) {
    if (value instanceof Uint8Array) return value;
  }
  return null;
}

function stringField(fields, number) {
  const bytes = firstBytes(fields, number);
  return bytes ? bytes.toString('utf8') : null;
}

function tensorFromFields(fields) {
  const dims = [];
  for (const value of fieldValues(fields, 1)) {
    if (typeof value === 'number') dims.push(value);
    else dims.push(...packedVarints(value));
  }
  const raw = firstBytes(fields, 9);
  let data;
  if (raw && raw.length > 0) {
    data = new Float32Array(raw.byteLength / 4);
    for (let i = 0; i < data.length; i++) data[i] = raw.readFloatLE(i * 4);
  } else {
    const floats = [];
    for (const value of fieldValues(fields, 4)) {
      if (typeof value === 'number') floats.push(value);
      else {
        for (let i = 0; i + 4 <= value.length; i += 4) floats.push(value.readFloatLE(i));
      }
    }
    data = Float32Array.from(floats);
  }
  const expected = dims.reduce((acc, d) => acc * d, 1);
  if (data.length !== expected) fail(`tensor has ${data.length} floats, dims imply ${expected}`);
  return { dims, data };
}

function floatToHalfBits(value) {
  const buffer = new ArrayBuffer(4);
  const view = new DataView(buffer);
  view.setFloat32(0, value, true);
  const bits = view.getUint32(0, true);
  const sign = (bits >>> 31) & 1;
  const exp = ((bits >>> 23) & 0xff) - 112;
  const mantissa = bits & 0x7fffff;
  if (exp >= 31) return (sign << 15) | 0x7c00;
  if (exp <= 0) {
    if (exp < -10) return sign << 15;
    const m = mantissa | 0x800000;
    const shift = 14 - exp;
    let half = m >>> shift;
    const rem = m & ((1 << shift) - 1);
    const halfway = 1 << (shift - 1);
    if (rem > halfway || (rem === halfway && (half & 1) === 1)) half += 1;
    return (sign << 15) | half;
  }
  let half = (exp << 10) | (mantissa >>> 13);
  const rem = mantissa & 0x1fff;
  if (rem > 0x1000 || (rem === 0x1000 && (half & 1) === 1)) half += 1;
  return (sign << 15) | half;
}

function parseModel(buffer) {
  const model = parseFields(buffer);
  const graphBytesList = fieldValues(model, 7).filter(v => v instanceof Uint8Array);
  if (graphBytesList.length !== 1) fail('expected exactly one graph');
  const graph = parseFields(graphBytesList[0]);
  const constants = new Map();
  for (const initBytes of fieldValues(graph, 5)) {
    const tensor = tensorFromFields(parseFields(initBytes));
    const name = stringField(parseFields(initBytes), 8);
    if (name) constants.set(name, tensor);
  }
  const nodes = [];
  for (const nodeBytes of fieldValues(graph, 1)) {
    const node = parseFields(nodeBytes);
    const inputs = fieldValues(node, 1).map(v => v.toString('utf8'));
    const outputs = fieldValues(node, 2).map(v => v.toString('utf8'));
    const opType = stringField(node, 4);
    const attributes = new Map();
    for (const attrBytes of fieldValues(node, 5)) {
      const attr = parseFields(attrBytes);
      const name = stringField(attr, 1);
      const tensorBytes = firstBytes(attr, 5);
      attributes.set(name, {
        intValue: fieldValues(attr, 3).find(v => typeof v === 'number') ?? null,
        stringValue: stringField(attr, 4),
        tensor: tensorBytes ? tensorFromFields(parseFields(tensorBytes)) : null,
      });
    }
    nodes.push({ inputs, outputs, opType, attributes });
    if (opType === 'Constant') {
      const value = attributes.get('value')?.tensor;
      if (!value) fail('Constant node without tensor value');
      constants.set(outputs[0], value);
    }
  }
  return { nodes, constants };
}

function buildExport() {
  const buffer = readFileSync(modelPath);
  const { nodes, constants } = parseModel(buffer);
  const layers = [];
  const weights = [];
  const params = [];
  let weightCursor = 0;
  let paramCursor = 0;
  let index = 0;
  const nextSignificant = () => {
    while (index < nodes.length && nodes[index].opType === 'Constant') index += 1;
    return nodes[index] ?? null;
  };
  const requireTensor = name => {
    const tensor = constants.get(name);
    if (!tensor) fail(`missing constant ${name}`);
    return tensor;
  };
  const readConv = expectedCin => {
    const node = nextSignificant();
    if (!node || node.opType !== 'Conv') fail(`expected Conv at graph position ${index}`);
    index += 1;
    const weight = requireTensor(node.inputs[1]);
    const bias = requireTensor(node.inputs[2]);
    const [cout, cin, kh, kw] = weight.dims;
    if (kh !== 3 || kw !== 3) fail(`expected 3x3 conv, got ${weight.dims}`);
    if (cin !== expectedCin) fail(`expected cin ${expectedCin}, got ${cin}`);
    if (bias.dims.length !== 1 || bias.dims[0] !== cout) fail('unexpected bias shape');
    const cinGroups = Math.ceil(cin / 4);
    const coutGroups = cout / 4;
    if (!Number.isInteger(coutGroups)) fail(`cout ${cout} is not a multiple of 4`);
    const weightOffset = weightCursor;
    for (let ocg = 0; ocg < coutGroups; ocg++) {
      for (let icg = 0; icg < cinGroups; icg++) {
        for (let tap = 0; tap < 9; tap++) {
          const ty = Math.floor(tap / 3);
          const tx = tap % 3;
          for (let icl = 0; icl < 4; icl++) {
            for (let ocl = 0; ocl < 4; ocl++) {
              const ic = icg * 4 + icl;
              const oc = ocg * 4 + ocl;
              let value = 0;
              if (ic < cin) value = weight.data[((oc * cin + ic) * 3 + ty) * 3 + tx];
              weights.push(floatToHalfBits(value));
              weightCursor += 1;
            }
          }
        }
      }
    }
    const biasOffset = paramCursor;
    for (const v of bias.data) { params.push(v); paramCursor += 1; }
    let slopeOffset = -1;
    const following = nodes[index];
    if (following && following.opType === 'Constant') nextSignificant();
    const after = nodes[index];
    if (after && after.opType === 'PRelu') {
      index += 1;
      const slope = requireTensor(after.inputs[1]);
      const flat = slope.data;
      if (flat.length !== cout) fail(`unexpected PRelu slope size ${flat.length}, expected ${cout}`);
      slopeOffset = paramCursor;
      for (const v of flat) { params.push(v); paramCursor += 1; }
    }
    layers.push({ cin, cout, weightOffset, biasOffset, slopeOffset });
    return { cout };
  };
  const first = readConv(3);
  let current = first.cout;
  for (let block = 0; block < 16; block++) {
    current = readConv(current).cout;
  }
  const last = readConv(current);
  if (last.cout !== 48) fail(`expected final conv cout 48, got ${last.cout}`);
  let node = nextSignificant();
  if (!node || node.opType !== 'DepthToSpace') fail('expected DepthToSpace after final conv');
  if ((node.attributes.get('blocksize')?.intValue ?? null) !== 4) fail('expected DepthToSpace blocksize 4');
  if ((node.attributes.get('mode')?.stringValue ?? '') !== 'CRD') fail('expected DepthToSpace mode CRD');
  index += 1;
  node = nextSignificant();
  if (!node || node.opType !== 'Resize') fail('expected Resize after DepthToSpace');
  if ((node.attributes.get('mode')?.stringValue ?? '') !== 'nearest') fail('expected Resize mode nearest');
  if ((node.attributes.get('coordinate_transformation_mode')?.stringValue ?? '') !== 'asymmetric') {
    fail('expected Resize coordinate_transformation_mode asymmetric');
  }
  const scales = requireTensor(node.inputs[2]);
  if (scales.dims.length !== 1 || scales.data.length !== 4
    || scales.data[0] !== 1 || scales.data[1] !== 1 || scales.data[2] !== 4 || scales.data[3] !== 4) {
    fail('expected Resize scales [1, 1, 4, 4]');
  }
  index += 1;
  node = nextSignificant();
  if (!node || node.opType !== 'Add') fail('expected Add after Resize');
  index += 1;
  node = nextSignificant();
  if (!node || node.opType !== 'Clip') fail('expected Clip after Add');

  const weightBytes = Buffer.alloc(weights.length * 2);
  weights.forEach((half, i) => weightBytes.writeUInt16LE(half, i * 2));
  const paramBytes = Buffer.alloc(params.length * 4);
  params.forEach((value, i) => paramBytes.writeFloatLE(value, i * 4));
  const header = Buffer.alloc(12);
  WEIGHTS_MAGIC.copy(header, 0);
  header.writeUInt32LE(weights.length, 4);
  header.writeUInt32LE(params.length, 8);
  const binary = Buffer.concat([header, weightBytes, paramBytes]);
  const layerLines = layers.map(layer =>
    `  { cin: ${layer.cin}, cout: ${layer.cout}, weightOffset: ${layer.weightOffset}, biasOffset: ${layer.biasOffset}, slopeOffset: ${layer.slopeOffset} },`,
  );
  const metadata = [
    'export interface WgslSrLayerMeta {',
    '  cin: number;',
    '  cout: number;',
    '  weightOffset: number;',
    '  biasOffset: number;',
    '  slopeOffset: number;',
    '}',
    'export const WGSL_SR_LAYERS: ReadonlyArray<WgslSrLayerMeta> = [',
    ...layerLines,
    '];',
    `export const WGSL_SR_WEIGHT_F16_COUNT = ${weights.length};`,
    `export const WGSL_SR_PARAM_F32_COUNT = ${params.length};`,
    '',
  ].join('\n');
  return { binary, metadata };
}

function main() {
  const check = process.argv.includes('--check');
  const cachePath = path.join(repositoryRoot, '.generated', 'realesrgan-wgsl-source.sha256');
  const sourceHash = createHash('sha256');
  sourceHash.update(readFileSync(modelPath));
  sourceHash.update(readFileSync(fileURLToPath(import.meta.url)));
  const currentHash = sourceHash.digest('hex');
  const outputHash = () => createHash('sha256')
    .update(readFileSync(weightsPath))
    .update(readFileSync(metadataPath))
    .digest('hex');
  const readCache = () => {
    try {
      return readFileSync(cachePath, 'utf8').trim();
    } catch {
      return null;
    }
  };
  if (!check && existsSync(weightsPath) && existsSync(metadataPath)
    && readCache() === `${currentHash} ${outputHash()}`) {
    console.log('realesrgan-wgsl: cached export is current, skipped.');
    return;
  }
  const { binary, metadata } = buildExport();
  if (check) {
    const hashOf = buf => createHash('sha256').update(buf).digest('hex').slice(0, 12);
    let ok = true;
    if (!existsSync(weightsPath) || !readFileSync(weightsPath).equals(binary)) {
      console.error(`realesrgan-wgsl export is stale: ${weightsPath} (${hashOf(binary)} expected)`);
      ok = false;
    }
    if (!existsSync(metadataPath) || readFileSync(metadataPath, 'utf8') !== metadata) {
      console.error(`realesrgan-wgsl metadata is stale: ${metadataPath}`);
      ok = false;
    }
    if (!ok) process.exit(1);
    console.log('realesrgan-wgsl export is current.');
    return;
  }
  let changed = false;
  if (!existsSync(weightsPath) || !readFileSync(weightsPath).equals(binary)) {
    writeFileSync(weightsPath, binary);
    changed = true;
  }
  if (!existsSync(metadataPath) || readFileSync(metadataPath, 'utf8') !== metadata) {
    writeFileSync(metadataPath, metadata);
    changed = true;
  }
  mkdirSync(path.dirname(cachePath), { recursive: true });
  writeFileSync(cachePath, `${currentHash} ${outputHash()}\n`);
  console.log(changed
    ? `realesrgan-wgsl: wrote ${binary.length} bytes of weights and ${metadata.length} bytes of metadata.`
    : 'realesrgan-wgsl: export already current, files unchanged.');
}

const invokedAsScript = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedAsScript) main();
