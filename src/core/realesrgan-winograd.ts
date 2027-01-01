export const WINOGRAD_WORKGROUP_WIDTH = 64;

const kernelTransform = [
  [1, 0, 0],
  [0.5, 0.5, 0.5],
  [0.5, -0.5, 0.5],
  [0, 0, 1],
];

const tapCoefficients = Array.from({ length: 16 }, (_, tap) => {
  const row = kernelTransform[tap >> 2]!;
  const col = kernelTransform[tap & 3]!;
  const terms: Array<[number, number]> = [];
  for (let k = 0; k < 9; k++) {
    const coefficient = row[Math.floor(k / 3)]! * col[k % 3]!;
    if (coefficient !== 0) terms.push([k, coefficient]);
  }
  return terms;
});

export function transformKernels(weights: Float16Array): Float16Array<ArrayBuffer> {
  const transformed = new Float16Array(weights.length / 9 * 16);
  const blocks = weights.length / 144;
  for (let tap = 0; tap < 16; tap++) {
    const terms = tapCoefficients[tap]!;
    for (let block = 0; block < blocks; block++) {
      for (let lane = 0; lane < 16; lane++) {
        let value = 0;
        for (const [k, coefficient] of terms) {
          value += coefficient * weights[(block * 9 + k) * 16 + lane]!;
        }
        transformed[(block * 16 + tap) * 16 + lane] = value;
      }
    }
  }
  return transformed;
}

function generate(count: number, emit: (index: number) => string): string {
  return Array.from({ length: count }, (_, i) => emit(i)).join('\n');
}

function inputTransform(index: number, at: (k: number) => string): string {
  return [
    `${at(0)} - ${at(2)}`, `${at(1)} + ${at(2)}`,
    `${at(2)} - ${at(1)}`, `${at(1)} - ${at(3)}`,
  ][index]!;
}

function outputTransform(index: number, at: (k: number) => string): string {
  return index === 0 ? `${at(0)} + ${at(1)} + ${at(2)}` : `${at(1)} - ${at(2)} - ${at(3)}`;
}

function tileStore(index: number, partialTiles: boolean, activate: boolean): string {
  const col = index % 2;
  const row = index >> 1;
  const value = activate ? `select(v${index} * slope, v${index}, v${index} >= vec4h(0))` : `v${index}`;
  const store = `outp[g * p.featureSize + (y + ${row + 1}u) * p.featurePitch + x + ${col + 1}u] = ${value};`;
  if (!partialTiles || index === 0) return store;
  const valid = [];
  if (col) valid.push('x + 1u < p.width');
  if (row) valid.push('y + 1u < p.height');
  return `if (${valid.join(' && ')}) { ${store} }`;
}

export function winogradMain(partialTiles: boolean, activate = true): string {
  const reads = generate(16, i =>
    `let r${i} = inp[inBase + q${i >> 2} + ${i % 4}u];`);
  const horizontal = generate(16, i =>
    `let h${i} = ${inputTransform(i % 4, k => 'r' + ((i & 12) + k))};`);
  const products = generate(4, col => generate(4, row => {
    const tap = row * 4 + col;
    return `
    let t${tap} = ${inputTransform(row, k => 'h' + (4 * k + col))};
    ${generate(2, j => {
      const sum = `s${j * 16 + tap}`;
      const matrix = `weights[((group + ${j}u) * 16u + c) * 16u + ${tap}u]`;
      const product = [3, 2, 1, 0].reduce((acc, i) =>
        `fma(${matrix}[${i}], vec4h(t${tap}[${i}]), ${acc})`, sum);
      return `${sum} = ${product};`;
    })}`;
  }));
  const stores = generate(2, j => `{
    let g = group + ${j}u;
    let bias = vec4h(params32[p.biasOffset + g]);
    ${activate ? 'let slope = vec4h(params32[p.slopeOffset + g]);' : ''}
    ${generate(8, i => `let u${i} = ${outputTransform(i % 2, k => 's' + (j * 16 + 4 * (i >> 1) + k))};`)}
    ${generate(4, i => `
    let v${i} = ${outputTransform(i >> 1, k => 'u' + (k * 2 + i % 2))} + bias;
    ${tileStore(i, partialTiles, activate)}`)}
  }`);
  return `@compute @workgroup_size(${WINOGRAD_WORKGROUP_WIDTH}, 1)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let work = gid.x / ${WINOGRAD_WORKGROUP_WIDTH}u;
  let localX = gid.x % ${WINOGRAD_WORKGROUP_WIDTH}u;
  let channel = work % p.regions[0].w;
  let spatial = work / p.regions[0].w;
  let x = (spatial * ${WINOGRAD_WORKGROUP_WIDTH}u + localX) * 2u + p.regions[0].x;
  let y = gid.y * 2u + p.regions[0].y;
  if (x >= p.width || y >= p.height) { return; }
  let group = channel * 2u;
  ${generate(32, i => `var s${i} = vec4h(0);`)}
  let q0 = y * p.featurePitch + x;
  let q1 = q0 + p.featurePitch;
  let q2 = q1 + p.featurePitch;
  let q3 = q2 + p.featurePitch;
  for (var c = 0u; c < 16u; c++) {
    let inBase = c * p.featureSize;
    ${reads}
    ${horizontal}
    ${products}
  }
  ${stores}
}`;
}
