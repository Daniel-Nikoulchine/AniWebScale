import type { ParsedConvShader } from './conv-fusion';

type Matrix = number[];
type Kernel = Matrix[];

function transformWeights(a: Matrix, b: Matrix, c: Matrix): Matrix[] {
  return [a, a.map((v, i) => (v + b[i]! + c[i]!) / 2), a.map((v, i) => (v - b[i]! + c[i]!) / 2), c];
}

function transformedKernel(shader: ParsedConvShader, input: number, negative: boolean): Kernel | null {
  const taps = new Map<number, Matrix>();
  for (const term of shader.terms) {
    const helper = shader.helpers.get(term.helperName)!;
    if (helper.sampledIndex !== input || helper.neg !== negative) continue;
    if (!helper.rel || Math.abs(term.ox) > 1 || Math.abs(term.oy) > 1) return null;
    const values = term.mat.split(',').map(token => token.trim() ? Number(token) : NaN);
    if (values.length !== 16 || !values.every(Number.isFinite)) return null;
    taps.set((term.oy + 1) * 3 + term.ox + 1, values);
  }
  if (taps.size !== 9) return null;
  const rows = [0, 3, 6].map(i => transformWeights(taps.get(i)!, taps.get(i + 1)!, taps.get(i + 2)!));
  const weights = rows.flat();
  return weights.every(matrix => matrix.every(value => Math.abs(value) <= 65504)) ? weights : null;
}

function transformInput(a: string, b: string, c: string, d: string): string[] {
  return [`${a} - ${c}`, `${b} + ${c}`, `${c} - ${b}`, `${b} - ${d}`];
}

function inverse(a: string, b: string, c: string, d: string): string[] {
  return [`${a} + ${b} + ${c}`, `${b} - ${c} - ${d}`];
}

export function emitWinograd(outputs: ParsedConvShader[], declarations: string[]): string | null {
  const inputs = outputs[0]!.sampledNames;
  if (inputs.length !== outputs.length || outputs.some(o => o.terms.length !== inputs.length * 18)) return null;
  const lines = ['enable f16;', ...declarations, '@compute @workgroup_size(4, 8)',
    'fn computeMain(@builtin(global_invocation_id) pixel: vec3u) {', 'let pos = vec2i(pixel.xy) * vec2i(2, 1);'];
  for (let o = 0; o < outputs.length; o++) {
    for (let x = 0; x < 4; x++) lines.push(`var r${o}_${x}: vec4h;`);
  }
  for (const [index, texture] of inputs.entries()) {
    const kernels: Kernel[][] = [];
    for (const negative of [false, true]) {
      const weights = outputs.map(shader => transformedKernel(shader, index, negative));
      if (!weights.every(matrix => matrix !== null)) return null;
      kernels.push(weights);
    }
    for (let y = 0; y < 3; y++) {
      lines.push('{');
      for (let x = 0; x < 4; x++) {
        lines.push(`let v${x} = vec4h(textureLoad(${texture}, pos + vec2i(${x - 1}, ${y - 1}), 0));`);
      }
      kernels.forEach((weights, sign) => {
        lines.push('{');
        for (let x = 0; x < 4; x++) lines.push(`let a${x} = max(${sign ? '-' : ''}v${x}, vec4h(0));`);
        transformInput('a0', 'a1', 'a2', 'a3').forEach((value, x) => {
          lines.push(`let t${x} = ${value};`);
          weights.forEach((w, o) => lines.push(`r${o}_${x} += mat4x4h(${w[y * 4 + x]!.join(',')}) * t${x};`));
        });
        lines.push('}');
      });
      lines.push('}');
    }
  }
  outputs.forEach((shader, o) => {
    inverse(`r${o}_0`, `r${o}_1`, `r${o}_2`, `r${o}_3`).forEach((value, x) => {
      lines.push(`textureStore(out_${o}, pos + vec2i(${x}, 0), vec4f(${value} + vec4h(${shader.bias ?? '0'})));`);
    });
  });
  return [...lines, '}'].join('\n');
}
