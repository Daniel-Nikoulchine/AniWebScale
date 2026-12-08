const PATCH_MARKER = '// anime4k-texture-load-clamp:v1';

const ANIME4K_OVERLAY_SIGNATURES = [
  'var tex_diff: texture_2d<f32>',
  'var tex_origin: texture_2d<f32>',
  'textureSample(tex_origin, mySampler, fragUV)',
  'textureSample(tex_diff, mySampler, fragUV)',
] as const;

const CLAMPED_OVERLAY_RETURN = /return\s+clamp\(\s*color_bilinear\s*\+\s*color_addon\s*,\s*vec4<f32>\(\s*0\.\s*,\s*0\.\s*,\s*0\.\s*,\s*0\.\s*\)\s*,\s*vec4<f32>\(\s*1\.\s*,\s*1\.\s*,\s*1\.\s*,\s*1\.\s*\)\s*\)\s*;/;

function isIdentifierCharacter(character: string | undefined): boolean {
  return character !== undefined && /[A-Za-z0-9_]/.test(character);
}

function isIdentifierStartCharacter(character: string | undefined): boolean {
  return character !== undefined && /[A-Za-z_]/.test(character);
}

function skipLineComment(source: string, start: number): number {
  const lineEnd = source.indexOf('\n', start + 2);
  return lineEnd < 0 ? source.length : lineEnd + 1;
}

function skipBlockComment(source: string, start: number): number {
  let depth = 1;
  let cursor = start + 2;
  while (cursor < source.length && depth > 0) {
    if (source.startsWith('/*', cursor)) {
      depth += 1;
      cursor += 2;
    } else if (source.startsWith('*/', cursor)) {
      depth -= 1;
      cursor += 2;
    } else {
      cursor += 1;
    }
  }
  return cursor;
}

function skipQuotedText(source: string, start: number): number {
  const quote = source[start];
  let cursor = start + 1;
  while (cursor < source.length) {
    if (source[cursor] === '\\') cursor += 2;
    else if (source[cursor] === quote) return cursor + 1;
    else cursor += 1;
  }
  return source.length;
}

function skipTrivia(source: string, start: number): number {
  let cursor = start;
  while (cursor < source.length) {
    if (/\s/.test(source[cursor]!)) cursor += 1;
    else if (source.startsWith('//', cursor)) cursor = skipLineComment(source, cursor);
    else if (source.startsWith('/*', cursor)) cursor = skipBlockComment(source, cursor);
    else break;
  }
  return cursor;
}

function zeroLiteralIgnoringTrivia(source: string): string | null {
  let cursor = skipTrivia(source, 0);
  const start = cursor;
  if (source[cursor] !== '0') return null;
  cursor += 1;
  if (source[cursor] === 'u' || source[cursor] === 'i') cursor += 1;
  const literal = source.slice(start, cursor);
  cursor = skipTrivia(source, cursor);
  return cursor === source.length ? literal : null;
}

function identifierIgnoringTrivia(source: string): string | null {
  let cursor = skipTrivia(source, 0);
  if (!isIdentifierStartCharacter(source[cursor])) return null;
  const start = cursor;
  cursor += 1;
  while (isIdentifierCharacter(source[cursor])) cursor += 1;
  const identifier = source.slice(start, cursor);
  cursor = skipTrivia(source, cursor);
  return cursor === source.length ? identifier : null;
}

function sampledTexture2DIdentifiers(source: string): Set<string> {
  const identifiers = new Set<string>();
  const textureType = 'texture_2d';
  let cursor = 0;

  while (cursor < source.length) {
    if (source.startsWith('//', cursor)) {
      cursor = skipLineComment(source, cursor);
      continue;
    }
    if (source.startsWith('/*', cursor)) {
      cursor = skipBlockComment(source, cursor);
      continue;
    }
    if (source[cursor] === '"' || source[cursor] === "'") {
      cursor = skipQuotedText(source, cursor);
      continue;
    }
    if (!isIdentifierStartCharacter(source[cursor])) {
      cursor += 1;
      continue;
    }

    const nameStart = cursor;
    cursor += 1;
    while (isIdentifierCharacter(source[cursor])) cursor += 1;
    const name = source.slice(nameStart, cursor);
    const colon = skipTrivia(source, cursor);
    if (source[colon] !== ':') continue;
    const typeStart = skipTrivia(source, colon + 1);
    if (!source.startsWith(textureType, typeStart)
        || isIdentifierCharacter(source[typeStart + textureType.length])) continue;
    const genericStart = skipTrivia(source, typeStart + textureType.length);
    if (source[genericStart] === '<') identifiers.add(name);
  }

  return identifiers;
}

interface ParsedCall {
  arguments: string[];
  end: number;
}

function parseCall(source: string, openParenthesis: number): ParsedCall | null {
  const argumentsFound: string[] = [];
  let argumentStart = openParenthesis + 1;
  let parenthesisDepth = 1;
  let bracketDepth = 0;
  let braceDepth = 0;
  let cursor = argumentStart;

  while (cursor < source.length) {
    if (source.startsWith('//', cursor)) {
      cursor = skipLineComment(source, cursor);
      continue;
    }
    if (source.startsWith('/*', cursor)) {
      cursor = skipBlockComment(source, cursor);
      continue;
    }
    if (source[cursor] === '"' || source[cursor] === "'") {
      cursor = skipQuotedText(source, cursor);
      continue;
    }

    const character = source[cursor];
    if (character === '(') parenthesisDepth += 1;
    else if (character === ')') {
      parenthesisDepth -= 1;
      if (parenthesisDepth === 0) {
        argumentsFound.push(source.slice(argumentStart, cursor).trim());
        return { arguments: argumentsFound, end: cursor + 1 };
      }
    } else if (character === '[') bracketDepth += 1;
    else if (character === ']') bracketDepth -= 1;
    else if (character === '{') braceDepth += 1;
    else if (character === '}') braceDepth -= 1;
    else if (character === ',' && parenthesisDepth === 1 && bracketDepth === 0 && braceDepth === 0) {
      argumentsFound.push(source.slice(argumentStart, cursor).trim());
      argumentStart = cursor + 1;
    }
    cursor += 1;
  }

  return null;
}

export function clampTextureLoadCoordinates(source: string): string {
  if (source.startsWith(PATCH_MARKER)) return source;

  const sampledTextures = sampledTexture2DIdentifiers(source);
  if (sampledTextures.size === 0) return source;

  const identifier = 'textureLoad';
  const chunks: string[] = [];
  let copiedThrough = 0;
  let cursor = 0;
  let replacements = 0;

  while (cursor < source.length) {
    if (source.startsWith('//', cursor)) {
      cursor = skipLineComment(source, cursor);
      continue;
    }
    if (source.startsWith('/*', cursor)) {
      cursor = skipBlockComment(source, cursor);
      continue;
    }
    if (source[cursor] === '"' || source[cursor] === "'") {
      cursor = skipQuotedText(source, cursor);
      continue;
    }
    if (!source.startsWith(identifier, cursor)
        || isIdentifierCharacter(source[cursor - 1])
        || isIdentifierCharacter(source[cursor + identifier.length])) {
      cursor += 1;
      continue;
    }

    const openParenthesis = skipTrivia(source, cursor + identifier.length);
    if (source[openParenthesis] !== '(') {
      cursor += identifier.length;
      continue;
    }
    const parsed = parseCall(source, openParenthesis);
    if (!parsed) break;

    const mip = parsed.arguments.length === 3
      ? zeroLiteralIgnoringTrivia(parsed.arguments[2]!)
      : null;
    if (mip) {
      const [texture, coordinate] = parsed.arguments;
      const textureIdentifier = texture ? identifierIgnoringTrivia(texture) : null;
      if (textureIdentifier && sampledTextures.has(textureIdentifier) && coordinate) {
        const boundedCoordinate = `clamp(vec2i(${coordinate}), vec2i(0), vec2i(textureDimensions(${texture})) - vec2i(1))`;
        chunks.push(source.slice(copiedThrough, cursor));
        chunks.push(`textureLoad(${texture}, ${boundedCoordinate}, ${mip})`);
        copiedThrough = parsed.end;
        replacements += 1;
      }
    }
    cursor = parsed.end;
  }

  if (replacements === 0) return source;
  chunks.push(source.slice(copiedThrough));
  return hoistComputeTextureDimensions(`${PATCH_MARKER}\n${chunks.join('')}`);
}

function hoistComputeTextureDimensions(source: string): string {
  const computeHeader = /(@compute[\s\S]*?fn\s+computeMain\s*\([^)]*\)\s*\{)/;
  const match = computeHeader.exec(source);
  if (!match || match.index === undefined) return source;

  const bodyStart = match.index + match[0].length;
  let depth = 1;
  let cursor = bodyStart;
  while (cursor < source.length && depth > 0) {
    if (source.startsWith('//', cursor)) {
      cursor = skipLineComment(source, cursor);
      continue;
    }
    if (source.startsWith('/*', cursor)) {
      cursor = skipBlockComment(source, cursor);
      continue;
    }
    if (source[cursor] === '{') depth += 1;
    else if (source[cursor] === '}') depth -= 1;
    cursor += 1;
  }
  if (depth !== 0) return source;

  const bodyEnd = cursor - 1;
  let body = source.slice(bodyStart, bodyEnd);
  const dimPattern = /vec2i\(textureDimensions\((\w+)\)\)\s*-\s*vec2i\(1\)/g;
  const counts = new Map<string, number>();
  for (const m of body.matchAll(dimPattern)) {
    counts.set(m[1]!, (counts.get(m[1]!) ?? 0) + 1);
  }
  const hoistedDecls: string[] = [];
  for (const [tex, count] of counts) {
    if (count < 2) continue;
    const varName = `_max_${tex}`;
    if (new RegExp(`\\b${varName}\\b`).test(body)) continue;
    hoistedDecls.push(`  let ${varName}: vec2i = vec2i(textureDimensions(${tex})) - vec2i(1);`);
    const perTex = new RegExp(`vec2i\\(textureDimensions\\(${tex}\\)\\)\\s*-\\s*vec2i\\(1\\)`, 'g');
    body = body.replace(perTex, varName);
  }
  if (hoistedDecls.length === 0) return source;
  return `${source.slice(0, bodyStart)}\n${hoistedDecls.join('\n')}${body}${source.slice(bodyEnd)}`;
}

export function preserveAnime4KIntermediateRange(source: string): string {
  if (!ANIME4K_OVERLAY_SIGNATURES.every(signature => source.includes(signature))) return source;
  return source.replace(CLAMPED_OVERLAY_RETURN, 'return color_bilinear + color_addon;');
}

export function stripOutOfBoundsGuard(source: string): string {
  const guardPattern = /let dim_out: vec2u = textureDimensions\(\w+\);\s*if \(pixel\.x >= dim_out\.x \|\| pixel\.y >= dim_out\.y\) \{\s*return;\s*\}/g;
  let result = source;
  let match: RegExpExecArray | null;
  guardPattern.lastIndex = 0;
  while ((match = guardPattern.exec(source)) !== null) {
    const dimUses = source.match(/\bdim_out\b/g)?.length ?? 0;
    if (dimUses !== 3) continue;
    result = result.replace(match[0], '');
    guardPattern.lastIndex = match.index + 1;
  }
  return result;
}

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

interface ParsedConvShader {
  sampledNames: string[];
  helpers: Map<string, HelperInfo>;
  terms: ConvTerm[];
  bias: string | null;
  hasMax4: boolean;
}

function parseConvShader(code: string): ParsedConvShader | null {
  const bindings = [...code.matchAll(/@binding\((\d+)\)\s+var\s+(\w+):\s*([^;]+);/g)]
    .map(m => ({ binding: Number(m[1]!), name: m[2]!, type: m[3]!.trim() }))
    .sort((a, b) => a.binding - b.binding);
  const sampled = bindings.filter(b => b.type.startsWith('texture_2d'));
  const storage = bindings.filter(b => b.type.startsWith('texture_storage_2d'));
  if (sampled.length === 0 || storage.length !== 1) return null;
  if (sampled.some((b, i) => b.binding !== i) || storage[0]!.binding !== sampled.length) return null;
  const sampledIndexByName = new Map(sampled.map((b, i) => [b.name, i]));
  const helpers = new Map<string, HelperInfo>();
  const helperPatterns = [
    /fn (go_\d+)\(pos: vec2u, x_off: i32, y_off: i32\) -> vec4f \{\s*return (max4\()?\s*(-?)textureLoad\((\w+),\s*vec2i\(i32\(pos\.x\) \+ x_off, i32\(pos\.y\) \+ y_off\)/g,
    /fn (g_\d+)\(pos: vec2u\) -> vec4f \{\s*return (max4\()?\s*(-?)textureLoad\((\w+),\s*pos,/g,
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

export interface FuseConvOptions {
  readonly expandDepth?: boolean;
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
  const max4Decl = [...relByKey.values()].some(Boolean)
    ? `\nfn max4(vector: vec4f, value: f32) -> vec4f {\n  return max(vector, vec4f(value));\n}\n`
    : '';
  let body = '';
  parsed.forEach((_, o) => { body += `  var r${o}: vec4f = vec4f(0.0);\n`; });
  for (const group of orderedGroups) {
    body += `  let ${group.varName}: vec4f = textureLoad(${first.sampledNames[group.sampledIndex]}, vec2i(i32(pixel.x) + (${group.ox}), i32(pixel.y) + (${group.oy})), 0);\n`;
    for (const use of group.uses) {
      body += `  r${use.outputIndex} += mat4x4<f32>(${use.mat}) * ${use.expr};\n`;
    }
  }
  parsed.forEach((p, o) => {
    if (p.bias !== null) body += `  r${o} += vec4f(${p.bias});\n`;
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
      const diffExpr = parsed.length === 1
        ? `vec4f(r0.${subpixel.component})`
        : `vec4f(r0.${subpixel.component}, r1.${subpixel.component}, r2.${subpixel.component}, r2.${subpixel.component})`;
      body += `  textureStore(tex_out_depth, out_xy_${index}, textureSampleLevel(tex_origin_depth, depthSampler, (vec2f(out_xy_${index}) + vec2f(0.5)) / vec2f(dim_out_depth), 0.0) + ${diffExpr});\n`;
    });
  } else {
    parsed.forEach((_, o) => { body += `  textureStore(out_${o}, pixel.xy, r${o});\n`; });
  }
  return `${declarations.join('\n')}\n${max4Decl}\n@compute\n@workgroup_size(8, 8)\nfn computeMain(@builtin(global_invocation_id) pixel: vec3u) {\n${body}}\n`;
}

export function fuseConvShaders(shaders: string[], options?: FuseConvOptions): string | null {
  if (shaders.length < 2) return null;
  if (options?.expandDepth && shaders.length !== 3) return null;
  const parsedList = shaders.map(parseConvShader);
  if (parsedList.some(p => p === null)) return null;
  return emitConvShaders(parsedList as ParsedConvShader[], options);
}

export function optimizeConvShader(shader: string): string | null {
  const parsed = parseConvShader(shader);
  if (!parsed) return null;
  return emitConvShaders([parsed]);
}

export function expandSingleDepthConvShader(shader: string): string | null {
  const parsed = parseConvShader(shader);
  if (!parsed) return null;
  return emitConvShaders([parsed], { expandDepth: true });
}

export function foldShaderIntoOrigin(shader: string, existingOriginVar?: string): string | null {
  const storage = /@group\(0\)\s+@binding\((\d+)\)\s+var\s+(\w+):\s*texture_storage_2d<rgba16float, write>;/;
  const output = storage.exec(shader);
  if (!output) return null;
  const store = new RegExp(`textureStore\\(${output[2]},\\s*pixel\\.xy,\\s*(result|r0)\\);`);
  if (!store.test(shader)) return null;

  if (existingOriginVar) {
    const origin = new RegExp(`@group\\(0\\)\\s+@binding\\(\\d+\\)\\s+var\\s+${existingOriginVar}:\\s*texture_2d<f32>;`);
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

interface VendorShaderPolicy {
  fuseConvShaders: typeof fuseConvShaders;
  optimizeConvShader: typeof optimizeConvShader;
  expandSingleDepthConvShader: typeof expandSingleDepthConvShader;
  foldShaderIntoOrigin: typeof foldShaderIntoOrigin;
  convGroupBase: typeof convGroupBase;
  stripOutOfBoundsGuard: typeof stripOutOfBoundsGuard;
  dispatchCompute: typeof dispatchAnime4KCompute;
  flushCompute: typeof flushCompute;
}

const computeBatches = new WeakMap<GPUCommandEncoder, GPUComputePassEncoder | null>();

function flushCompute(encoder: GPUCommandEncoder): void {
  const pass = computeBatches.get(encoder);
  if (!pass) return;
  pass.end();
  computeBatches.set(encoder, null);
}

export function encodeAnime4KPass(
  pipeline: { pass(encoder: GPUCommandEncoder): void },
  encoder: GPUCommandEncoder,
): void {
  computeBatches.set(encoder, null);
  try {
    pipeline.pass(encoder);
  } finally {
    flushCompute(encoder);
    computeBatches.delete(encoder);
  }
}

export function dispatchAnime4KCompute(
  encoder: GPUCommandEncoder,
  pipeline: GPUComputePipeline,
  group: GPUBindGroup,
  width: number,
  height: number,
): void {
  const batch = computeBatches.get(encoder);
  const pass = batch ?? encoder.beginComputePass();
  if (batch !== undefined) computeBatches.set(encoder, pass);
  pass.setPipeline(pipeline);
  pass.setBindGroup(0, group);
  pass.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(height / 8));
  if (batch === undefined) pass.end();
}

interface VendorCoreState {
  byDevice: WeakMap<GPUDevice, Array<{ prepare(): Promise<void> }>>;
  producerByTexture: WeakMap<object, unknown>;
  shaderPolicy?: VendorShaderPolicy;
}

const vendorCoreKey = Symbol.for('aniwebscale.core.v1');
const scope = globalThis as unknown as { [symbol: symbol]: VendorCoreState | undefined };

export function discardPendingAnime4KConvs(device: GPUDevice): void {
  scope[vendorCoreKey]?.byDevice.delete(device);
}

export async function prepareAnime4KConvs(device: GPUDevice): Promise<void> {
  const queue = scope[vendorCoreKey]?.byDevice.get(device);
  if (!queue?.length || typeof device.createComputePipelineAsync !== 'function') return;
  const preparation = queue.map(conv => conv.prepare());
  queue.length = 0;
  await Promise.all(preparation);
}

export class Anime4KComputePipeline {
  private pipeline?: GPUComputePipeline;

  constructor(
    private readonly device: GPUDevice,
    private readonly descriptor: GPUComputePipelineDescriptor,
  ) {}

  get(): GPUComputePipeline {
    return this.pipeline ??= this.device.createComputePipeline(this.descriptor);
  }

  async prepare(): Promise<void> {
    if (!this.pipeline && typeof this.device.createComputePipelineAsync === 'function') {
      this.pipeline = await this.device.createComputePipelineAsync(this.descriptor);
    }
  }
}

function installVendorShaderPolicy(): void {
  const state = scope[vendorCoreKey] ?? (scope[vendorCoreKey] = {
    byDevice: new WeakMap(),
    producerByTexture: new WeakMap(),
  });
  state.shaderPolicy = {
    fuseConvShaders,
    optimizeConvShader,
    expandSingleDepthConvShader,
    foldShaderIntoOrigin,
    convGroupBase,
    stripOutOfBoundsGuard,
    dispatchCompute: dispatchAnime4KCompute,
    flushCompute,
    };
}

export function createAnime4KShaderDevice(
  device: GPUDevice,
  onTextureCreated?: (texture: GPUTexture) => void,
): GPUDevice {
  const createShaderModule = device.createShaderModule.bind(device);
  const createTexture = device.createTexture.bind(device);
  const shaderModules = new Map<string, GPUShaderModule>();
  const bindGroupLayouts = new Map<string, GPUBindGroupLayout>();
  const pipelineLayouts = new WeakMap<GPUBindGroupLayout, GPUPipelineLayout>();
  installVendorShaderPolicy();
  return new Proxy(device, {
    get(target, property) {
      if (property === 'createShaderModule') {
        return (descriptor: GPUShaderModuleDescriptor): GPUShaderModule => {
          const cached = shaderModules.get(descriptor.code);
          if (cached && !descriptor.compilationHints) return cached;
          const module = createShaderModule({
            ...descriptor,
            code: stripOutOfBoundsGuard(preserveAnime4KIntermediateRange(clampTextureLoadCoordinates(descriptor.code))),
          });
          if (!descriptor.compilationHints) shaderModules.set(descriptor.code, module);
          return module;
        };
      }
      if (property === 'createBindGroupLayout') {
        return (descriptor: GPUBindGroupLayoutDescriptor): GPUBindGroupLayout => {
          if (!Array.isArray(descriptor.entries)) return target.createBindGroupLayout(descriptor);
          const key = JSON.stringify(descriptor.entries);
          const cached = bindGroupLayouts.get(key);
          if (cached) return cached;
          const layout = target.createBindGroupLayout(descriptor);
          bindGroupLayouts.set(key, layout);
          return layout;
        };
      }
      if (property === 'createPipelineLayout') {
        return (descriptor: GPUPipelineLayoutDescriptor): GPUPipelineLayout => {
          const layouts = descriptor.bindGroupLayouts;
          if (descriptor.immediateSize || !Array.isArray(layouts) || layouts.length !== 1 || !layouts[0]) {
            return target.createPipelineLayout(descriptor);
          }
          const cached = pipelineLayouts.get(layouts[0]);
          if (cached) return cached;
          const layout = target.createPipelineLayout(descriptor);
          pipelineLayouts.set(layouts[0], layout);
          return layout;
        };
      }
      if (property === 'createTexture') {
        return (descriptor: GPUTextureDescriptor): GPUTexture => {
          const texture = createTexture({
            ...descriptor,
            usage: descriptor.usage | GPUTextureUsage.COPY_SRC,
          });
          onTextureCreated?.(texture);
          return texture;
        };
      }
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
