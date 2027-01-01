import { emitWinograd } from './anime4k-winograd';

interface HelperInfo {
  sampledIndex: number;
  neg: boolean;
  rel: boolean;
}

interface ConvTerm {
  mat: string;
  helperName: string;
  ox: number;
  oy: number;
}

export interface ParsedConvShader {
  sampledNames: string[];
  helpers: Map<string, HelperInfo>;
  terms: ConvTerm[];
  bias: string | null;
  hasMax4: boolean;
}

function parseConvShader(code: string): ParsedConvShader | null {
  const bindings = [...code.matchAll(/@binding\((\d+)\)\s*var\s+(\w+):\s*([^;]+);/g)]
    .map(m => ({ binding: Number(m[1]!), name: m[2]!, type: m[3]!.trim() }))
    .sort((a, b) => a.binding - b.binding);
  const sampled = bindings.filter(b => b.type.startsWith('texture_2d'));
  const storage = bindings.filter(b => b.type.startsWith('texture_storage_2d'));
  if (sampled.length === 0 || storage.length !== 1) return null;
  if (sampled.some((b, i) => b.binding !== i) || storage[0]!.binding !== sampled.length) return null;
  const sampledIndexByName = new Map(sampled.map((b, i) => [b.name, i]));
  const helpers = new Map<string, HelperInfo>();
  const helperPatterns = [
    /fn (go_\d+)\(pos: vec2u,\s*x_off: i32,\s*y_off: i32\)\s*->\s*vec4f\s*\{\s*return (max4\()?\s*(-?)textureLoad\((\w+),\s*vec2i\(i32\(pos\.x\)\s*\+\s*x_off,\s*i32\(pos\.y\)\s*\+\s*y_off\)/g,
    /fn (g_\d+)\(pos: vec2u\)\s*->\s*vec4f\s*\{\s*return (max4\()?\s*(-?)textureLoad\((\w+),\s*pos,/g,
  ];
  for (const pattern of helperPatterns) {
    for (const m of code.matchAll(pattern)) {
      const sampledIndex = sampledIndexByName.get(m[4]!);
      if (sampledIndex === undefined) return null;
      helpers.set(m[1]!, { sampledIndex, neg: m[3] === '-', rel: Boolean(m[2]) });
    }
  }
  const terms: ConvTerm[] = [];
  for (const m of code.matchAll(/mat4x4<f32>\(([^)]*)\)\s*\*\s*(go_\d+)\(pixel\.xy,\s*(-?\d+),\s*(-?\d+)\)/g)) {
    terms.push({ mat: m[1]!, helperName: m[2]!, ox: Number(m[3]!), oy: Number(m[4]!) });
  }
  for (const m of code.matchAll(/mat4x4<f32>\(([^)]*)\)\s*\*\s*(g_\d+)\(pixel\.xy\)/g)) {
    terms.push({ mat: m[1]!, helperName: m[2]!, ox: 0, oy: 0 });
  }
  if (terms.length === 0) return null;
  if (terms.some(t => !helpers.has(t.helperName))) return null;
  const biasMatches = [...code.matchAll(/result \+= vec4f\(([^)]*)\);/g)];
  const bias = biasMatches.length > 0 ? biasMatches[biasMatches.length - 1]![1]! : null;
  if (!/textureStore\(\w+,\s*pixel\.xy,\s*result\);/.test(code)) return null;
  return {
    sampledNames: sampled.map(b => b.name),
    helpers,
    terms,
    bias,
    hasMax4: /fn max4\(/.test(code),
  };
}

function helperExpr(helper: HelperInfo, valueName: string): string {
  const core = helper.neg ? `-${valueName}` : valueName;
  return helper.rel ? `max4(${core}, 0.0)` : core;
}

interface FuseConvOptions {
  readonly expandDepth?: boolean;
  readonly halfMat?: boolean;
  readonly architecture?: string;
}

function emitConvShaders(parsed: ParsedConvShader[], options?: FuseConvOptions): string | null {
  if (parsed.length === 0) return null;
  const first = parsed[0]!;
  for (const p of parsed) {
    if (p.sampledNames.length !== first.sampledNames.length) return null;
    if (p.sampledNames.some((name, i) => name !== first.sampledNames[i])) return null;
  }
  const relByKey = new Map<string, boolean>();
  for (const p of parsed) {
    for (const helper of p.helpers.values()) {
      const key = `${helper.sampledIndex}|${helper.neg ? 1 : 0}`;
      const existing = relByKey.get(key);
      if (existing !== undefined && existing !== helper.rel) return null;
      relByKey.set(key, helper.rel);
    }
  }
  interface TapGroup {
    readonly sampledIndex: number;
    readonly ox: number;
    readonly oy: number;
    readonly varName: string;
    readonly uses: Array<{ outputIndex: number; mat: string; expr: string }>;
  }
  const tapGroups = new Map<string, TapGroup>();
  let loadCounter = 0;
  const tapGroupFor = (sampledIndex: number, ox: number, oy: number): TapGroup => {
    const key = `${ox}|${oy}|${sampledIndex}`;
    const existing = tapGroups.get(key);
    if (existing) return existing;
    const group: TapGroup = {
      sampledIndex,
      ox,
      oy,
      varName: `v${loadCounter}`,
      uses: [],
    };
    loadCounter += 1;
    tapGroups.set(key, group);
    return group;
  };
  parsed.forEach((p, outputIndex) => {
    for (const t of p.terms) {
      const helper = p.helpers.get(t.helperName) as HelperInfo;
      const group = tapGroupFor(helper.sampledIndex, t.ox, t.oy);
      group.uses.push({ outputIndex, mat: t.mat, expr: helperExpr(helper, group.varName) });
    }
  });
  const orderedGroups = [...tapGroups.values()].sort((a, b) =>
    (a.oy - b.oy) || (a.ox - b.ox) || (a.sampledIndex - b.sampledIndex));
  const inputCount = first.sampledNames.length;
  const declarations = first.sampledNames.map((name, i) => `@group(0) @binding(${i}) var ${name}: texture_2d<f32>;`);
  if (options?.expandDepth) {
    declarations.push(`@group(0) @binding(${inputCount}) var depthSampler: sampler;`);
    declarations.push(`@group(0) @binding(${inputCount + 1}) var tex_origin_depth: texture_2d<f32>;`);
    declarations.push(`@group(0) @binding(${inputCount + 2}) var tex_out_depth: texture_storage_2d<rgba16float, write>;`);
  } else {
    parsed.forEach((_, o) => {
      declarations.push(`@group(0) @binding(${inputCount + o}) var out_${o}: texture_storage_2d<rgba16float, write>;`);
    });
  }
  if (options?.halfMat && options.architecture === 'rdna-2' && !options.expandDepth) {
    const winograd = emitWinograd(parsed, declarations);
    if (winograd) return winograd;
  }
  const halfMat = options?.halfMat ?? false;
  const max4Decl = [...relByKey.values()].some(Boolean)
    ? (halfMat
      ? `\nfn max4(vector: vec4<f16>, value: f16) -> vec4<f16> {\n  return max(vector, vec4<f16>(value));\n}\n`
      : `\nfn max4(vector: vec4f, value: f32) -> vec4f {\n  return max(vector, vec4f(value));\n}\n`)
    : '';
  let body = '';
  parsed.forEach((_, o) => { body += halfMat ? `  var r${o}: vec4<f16> = vec4<f16>(0.0);\n` : `  var r${o}: vec4f = vec4f(0.0);\n`; });
  for (const group of orderedGroups) {
    body += halfMat
      ? `  let ${group.varName}: vec4<f16> = vec4<f16>(textureLoad(${first.sampledNames[group.sampledIndex]}, vec2i(i32(pixel.x) + (${group.ox}), i32(pixel.y) + (${group.oy})), 0));\n`
      : `  let ${group.varName}: vec4f = textureLoad(${first.sampledNames[group.sampledIndex]}, vec2i(i32(pixel.x) + (${group.ox}), i32(pixel.y) + (${group.oy})), 0);\n`;
    for (const use of group.uses) {
      body += halfMat
        ? `  r${use.outputIndex} += mat4x4<f16>(${use.mat}) * ${use.expr};\n`
        : `  r${use.outputIndex} += mat4x4<f32>(${use.mat}) * ${use.expr};\n`;
    }
  }
  parsed.forEach((p, o) => {
    if (p.bias !== null) body += halfMat ? `  r${o} += vec4<f16>(${p.bias});\n` : `  r${o} += vec4f(${p.bias});\n`;
  });
  if (options?.expandDepth) {
    const subpixels = [
      { dx: 0, dy: 0, component: 'x' },
      { dx: 1, dy: 0, component: 'y' },
      { dx: 0, dy: 1, component: 'z' },
      { dx: 1, dy: 1, component: 'w' },
    ];
    body += `  let dim_out_depth: vec2u = textureDimensions(tex_origin_depth) * 2u;\n`;
    subpixels.forEach((subpixel, index) => {
      body += `  let out_xy_${index}: vec2u = vec2u(2u * pixel.x + ${subpixel.dx}u, 2u * pixel.y + ${subpixel.dy}u);\n`;
      const comp = (i: number) => halfMat ? `f32(r${i}.${subpixel.component})` : `r${i}.${subpixel.component}`;
      const diffExpr = parsed.length === 1
        ? `vec4f(${comp(0)})`
        : `vec4f(${comp(0)}, ${comp(1)}, ${comp(2)}, ${comp(2)})`;
      body += `  textureStore(tex_out_depth, out_xy_${index}, textureSampleLevel(tex_origin_depth, depthSampler, (vec2f(out_xy_${index}) + vec2f(0.5)) / vec2f(dim_out_depth), 0.0) + ${diffExpr});\n`;
    });
  } else {
    parsed.forEach((_, o) => { body += halfMat ? `  textureStore(out_${o}, pixel.xy, vec4<f32>(r${o}));\n` : `  textureStore(out_${o}, pixel.xy, r${o});\n`; });
  }
  return `${halfMat ? 'enable f16;\n' : ''}${declarations.join('\n')}\n${max4Decl}\n@compute\n@workgroup_size(8, 8)\nfn computeMain(@builtin(global_invocation_id) pixel: vec3u) {\n${body}}\n`;
}

const fusedShaderCache = new Map<string, string | null>();

export function fuseConvShaders(shaders: string[], options?: FuseConvOptions): string | null {
  if (shaders.length < 2) return null;
  if (options?.expandDepth && shaders.length !== 3) return null;
  const key = `${shaders.join('\u0000')}|${options?.expandDepth ? 1 : 0}|${options?.halfMat ? 1 : 0}|${options?.architecture ?? ''}`;
  const cached = fusedShaderCache.get(key);
  if (cached !== undefined) return cached;
  const parsedList = shaders.map(parseConvShader);
  const result = parsedList.some(p => p === null)
    ? null
    : emitConvShaders(parsedList as ParsedConvShader[], options);
  if (fusedShaderCache.size >= 64) fusedShaderCache.clear();
  fusedShaderCache.set(key, result);
  return result;
}

export function optimizeConvShader(shader: string, options?: FuseConvOptions): string | null {
  const parsed = parseConvShader(shader);
  if (!parsed) return null;
  return emitConvShaders([parsed], options);
}

export function expandSingleDepthConvShader(shader: string, options?: FuseConvOptions): string | null {
  const parsed = parseConvShader(shader);
  if (!parsed) return null;
  return emitConvShaders([parsed], { ...options, expandDepth: true });
}

export function foldShaderIntoOrigin(shader: string, existingOriginVar?: string): string | null {
  const storage = /@group\(0\)\s*@binding\((\d+)\)\s*var\s+(\w+):\s*texture_storage_2d<rgba16float, write>;/;
  const output = storage.exec(shader);
  if (!output) return null;
  const store = new RegExp(`textureStore\\(${output[2]},\\s*pixel\\.xy,\\s*(vec4<f32>\\((?:result|r0)\\)|result|r0)\\);`);
  if (!store.test(shader)) return null;

  if (existingOriginVar) {
    const origin = new RegExp(`@group\\(0\\)\\s*@binding\\(\\d+\\)\\s*var\\s+${existingOriginVar}:\\s*texture_2d<f32>;`);
    if (!origin.test(shader)) return null;
    return shader.replace(store, `textureStore(${output[2]}, pixel.xy, $1 + textureLoad(${existingOriginVar}, vec2i(pixel.xy), 0));`);
  }

  if (Number(output[1]) >= 16) return null;
  return shader.replace(store, `textureStore(${output[2]}, pixel.xy, $1 + textureLoad(tex_origin_fold, vec2i(pixel.xy), 0));`)
    .replace(storage, [
      `@group(0) @binding(${output[1]}) var tex_origin_fold: texture_2d<f32>;`,
      `@group(0) @binding(${Number(output[1]) + 1}) var ${output[2]}: texture_storage_2d<rgba16float, write>;`,
    ].join('\n'));
}

export function convGroupBase(shader: string): { base: string; index: number } | null {
  const m = shader.match(/\/\/ Name: ([^\n\r]+)/);
  if (!m) return null;
  const mm = m[1]!.trim().match(/^(.+tf)([12])?$/);
  if (!mm) return null;
  return { base: mm[1]!, index: mm[2] ? Number(mm[2]) : 0 };
}
