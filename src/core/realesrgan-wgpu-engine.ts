import { transformKernels, winogradMain, WINOGRAD_WORKGROUP_WIDTH } from './realesrgan-winograd';
import { intersectChange, MAX_REGIONS, type TextureUpdate } from '../shared/realesrgan-regions';
import type { PanUpdate } from '../shared/realesrgan-pan';
import { ensureByteToF32 } from '../shared/realesrgan-pixels';
import { contentRectKey, fullContentRect, isFullFrame, type ContentRect } from '../shared/realesrgan-letterbox';
import {
  WGSL_SR_LAYERS,
  WGSL_SR_PARAM_F32_COUNT,
  WGSL_SR_WEIGHT_F16_COUNT,
} from '../shared/generated-wgsl-sr';
import { log } from '../utils/logger';

const WORKGROUP_X = 16;
const WORKGROUP_Y = 4;
const UNIFORM_STRIDE_BYTES = 256;
const MAX_INPUT_PIXELS = 1_048_576;
const MAX_INPUT_DIM = 2048;

const regionParams = `regions: array<vec4u, ${MAX_REGIONS + 1}>,`;

const regionWGSL = `
fn extent(region: vec4u) -> vec2u {
  return vec2u(region.w & 65535u, region.w >> 16u);
}

fn regionPosition(pos: vec2u, origin: vec2u, gap: u32) -> vec2u {
  if (gap == 0u) { return pos + origin; }
  let skip = vec2u(gap & 65535u, gap >> 16u);
  return pos + select(vec2u(0), skip, pos >= origin);
}
`;

function convolutionShape(groupX: number, groupY: number, splits: number) {
  return { groupX, groupY, splits, pipelines: new Map<number, GPUComputePipeline>() };
}

const PATCH_PIXEL_LIMIT = 12_000;
const WINOGRAD_FULL_COVERAGE = 0.75;
const WINOGRAD_PATCH_PIXELS = 65_536;
const WINOGRAD_PATCH_SIDE = 128;
const PIXELS_PER_THREAD = 2;
const transformedWeightCache = new WeakMap<ArrayBuffer, Map<number, Float16Array<ArrayBuffer>>>();

function convHeader(half: boolean): string {
  const ct = half ? 'vec4<f16>' : 'vec4f';
  const m4 = half ? 'mat4x4<f16>' : 'mat4x4<f32>';
  const zero = `${ct}(0.0)`;
  return `${half ? 'enable f16;\n' : ''}struct Params {
  width: u32, height: u32, cinGroups: u32, flags: u32,
  biasOffset: u32, slopeOffset: u32, featurePitch: u32, featureSize: u32,
  ${regionParams}
}
@group(0) @binding(0) var<storage, read> inp: array<${ct}>;
@group(0) @binding(1) var<storage, read> weights: array<${m4}>;
@group(0) @binding(2) var<storage, read> params32: array<vec4f>;
@group(0) @binding(3) var<storage, read_write> outp: array<${ct}>;
@group(0) @binding(4) var<uniform> p: Params;
${regionWGSL}
fn readPixel(x: u32, y: u32, plane: u32) -> ${ct} {
  if (x >= p.width || y >= p.height) { return ${zero}; }
  return inp[plane + y * select(p.featurePitch, p.width, p.cinGroups == 1u) + x];
}
`;
}

function convWGSL(coutGroups: number, half: boolean, { groupX, groupY, splits }: ReturnType<typeof convolutionShape>): string {
  const ct = half ? 'vec4<f16>' : 'vec4f';
  const zero = `${ct}(0.0)`;
  const groups = coutGroups / splits;
  const generate = (code: (i: number) => string): string =>
    Array.from({ length: groups }, (_, i) => code(i)).join('\n');
  const accDecls = generate(i => `  var a${i} = ${zero};
  var b${i} = ${zero};`);
  const products = generate(i => `        let mat${i} = weights[((group + ${i}u) * p.cinGroups + icg) * 9u + tap];
        a${i} += mat${i} * first;
        b${i} += mat${i} * second;`);
  const stores = generate(i => `  {
    let bias = ${ct}(params32[p.biasOffset + group + ${i}u]);
    var r0 = a${i} + bias;
    var r1 = b${i} + bias;
    if ((p.flags & 1u) != 0u) {
      let slope = ${ct}(params32[p.slopeOffset + group + ${i}u]);
      r0 = select(r0 * slope, r0, r0 >= ${zero});
      r1 = select(r1 * slope, r1, r1 >= ${zero});
    }
    let plane = (group + ${i}u) * p.featureSize + origin + pos.y * p.featurePitch;
    outp[plane + pos.x] = r0;
    if (start.x + 1u < size.x) { outp[plane + nextX] = r1; }
  }`);
  return `${convHeader(half)}@compute @workgroup_size(${groupX}, ${groupY})
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let region = p.regions[gid.z / ${splits}u];
  let start = vec2u(gid.x * ${PIXELS_PER_THREAD}u, gid.y);
  let size = extent(region);
  if (any(start >= size)) { return; }
  let pos = regionPosition(start, region.xy, region.z);
  let nextX = regionPosition(start + vec2u(1, 0), region.xy, region.z).x;
  let group = (gid.z % ${splits}u) * ${groups}u;
  let origin = select(0u, p.featurePitch + 1u, p.featurePitch != p.width);
${accDecls}
  for (var icg = 0u; icg < p.cinGroups; icg++) {
    let plane = icg * p.featureSize + select(origin, 0u, p.cinGroups == 1u);
    for (var ty = 0u; ty < 3u; ty++) {
      let y = pos.y + ty - 1u;
      var first = readPixel(pos.x - 1u, y, plane);
      for (var tx = 0u; tx < 3u; tx++) {
        let second = readPixel(nextX + tx - 1u, y, plane);
        if (nextX != pos.x + 1u) { first = readPixel(pos.x + tx - 1u, y, plane); }
        let tap = ty * 3u + tx;
${products}
        first = second;
      }
    }
  }
${stores}
}
`;
}

const frameParams = `struct Params {
  width: u32, height: u32, stride: u32, padding: u32,
  crop: vec2u, featurePitch: u32, featureSize: u32,
  ${regionParams}
}`;

function convertRgbaWGSL(half: boolean): string {
  const t = half ? 'f16' : 'f32';
  return `${half ? 'enable f16;\n' : ''}${frameParams}
@group(0) @binding(0) var<storage, read> src: array<u32>;
@group(0) @binding(1) var<storage, read_write> dst: array<vec4<${t}>>;
@group(0) @binding(2) var<uniform> p: Params;
@group(0) @binding(3) var<storage, read> normalized: array<f32>;
@compute @workgroup_size(16, 4)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  if (gid.x >= p.width || gid.y >= p.height) { return; }
  let idx = gid.y * p.width + gid.x;
  let px = src[(gid.y + p.crop.y) * p.stride + gid.x + p.crop.x];
  let rgb = vec3u(px, px >> 8u, px >> 16u) & vec3u(255u);
  dst[idx] = vec4<${t}>(vec4f(normalized[rgb.x], normalized[rgb.y], normalized[rgb.z], 0.0));
}
`;
}

function convertPlanarWGSL(half: boolean): string {
  const t = half ? 'f16' : 'f32';
  return `${half ? 'enable f16;\n' : ''}${frameParams}
@group(0) @binding(0) var<storage, read> src: array<f32>;
@group(0) @binding(1) var<storage, read_write> dst: array<vec4<${t}>>;
@group(0) @binding(2) var<uniform> p: Params;
@compute @workgroup_size(16, 4)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  if (gid.x >= p.width || gid.y >= p.height) { return; }
  let idx = i32(gid.y * p.width + gid.x);
  let hw = i32(p.width * p.height);
  dst[idx] = vec4<${t}>(vec4f(src[idx], src[hw + idx], src[2 * hw + idx], 0.0));
}
`;
}

function finalWGSL(half: boolean, texture: boolean): string {
  const t = half ? 'f16' : 'f32';
  return `${half ? 'enable f16;\n' : ''}${frameParams}
@group(0) @binding(0) var<storage, read> depth: array<vec4<${t}>>;
@group(0) @binding(1) var<storage, read> inp3: array<vec4<${t}>>;
@group(0) @binding(2) ${texture ? 'var outputTex: texture_storage_2d<rgba8unorm, write>;' : 'var<storage, read_write> outBytes: array<vec4u>;'}
@group(0) @binding(3) var<uniform> p: Params;
${regionWGSL}
@compute @workgroup_size(16, 4)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let region = p.regions[gid.z];
  let start = vec2u(gid.x, gid.y >> 2u);
  if (any(start >= extent(region))) { return; }
  let pos = regionPosition(start, region.xy, region.z);
  let row = gid.y & 3u;
  let origin = select(0u, p.featurePitch + 1u, p.featurePitch != p.width);
  let base = origin + pos.y * p.featurePitch + pos.x;
  let low = vec4f(inp3[pos.y * p.width + pos.x]);
  var words = vec4u(255u << 24u);
  for (var c = 0u; c < 3u; c++) {
    let sr = vec4f(depth[(c * 4u + row) * p.featureSize + base]);
    let v = clamp(sr + low[c], vec4f(0.0), vec4f(1.0));
    words |= vec4u(v * 255.0 + 0.5) << vec4u(c * 8u);
  }
  ${texture
    ? `let dst = (pos + p.crop) * 4u + vec2u(0, row);
  for (var x = 0u; x < 4u; x++) {
    textureStore(outputTex, dst + vec2u(x, 0), unpack4x8unorm(words[x]));
  }`
    : 'outBytes[(pos.y * 4u + row) * p.width + pos.x] = words;'}
}
`;
}

interface TextureTarget {
  pixels: GPUBuffer;
  output: GPUTexture;
  crop: ContentRect;
  changed: TextureUpdate;
}

function convolutionRegion(crop: ContentRect, changed: ContentRect | PanUpdate, radius: number) {
  if ('reuse' in changed) {
    const horizontal = changed.dx !== 0;
    const shift = horizontal ? changed.dx : changed.dy;
    const split = radius + Math.max(0, -shift);
    const span = radius * 2 + Math.abs(shift);
    return horizontal
      ? { x: split, y: 0, width: span, height: crop.height, gap: crop.width - span }
      : { x: 0, y: split, width: crop.width, height: span, gap: (crop.height - span) << 16 };
  }
  const x = Math.max(0, changed.x - crop.x - radius);
  const y = Math.max(0, changed.y - crop.y - radius);
  const right = Math.min(crop.width, changed.x - crop.x + changed.width + radius);
  const bottom = Math.min(crop.height, changed.y - crop.y + changed.height + radius);
  return { x, y, width: right - x, height: bottom - y, gap: 0 };
}

function writeRegions(
  words: Uint32Array, offset: number, crop: ContentRect, changed: TextureUpdate, radius: number,
) {
  let width = 0, height = 0, count = 0;
  function append(area: ContentRect, gap = 0): void {
    words[offset++] = area.x;
    words[offset++] = area.y;
    words[offset++] = gap;
    words[offset++] = area.width | (area.height << 16);
    width = Math.max(width, area.width);
    height = Math.max(height, area.height);
    ++count;
  }
  if ('regions' in changed) {
    const pan = changed.pan;
    let interior: ContentRect | null = null;
    if (pan) {
      const border = convolutionRegion(crop, pan, radius);
      append(border, border.gap);
      interior = {
        x: border.x,
        y: border.y,
        width: crop.width - (pan.dx ? border.width : 0),
        height: crop.height - (pan.dy ? border.height : 0),
      };
    }
    for (const rect of changed.regions) {
      const region = convolutionRegion(crop, rect, radius);
      const area = interior ? intersectChange(region, interior) : region;
      if (area) append(area);
    }
  } else {
    const area = convolutionRegion(crop, changed, radius);
    append(area, area.gap);
  }
  return { width, height, count };
}

interface SizeConfig {
  width: number;
  height: number;
  featurePitch: number;
  featureSize: number;
  inputF16: GPUBuffer;
  featA: GPUBuffer;
  featB: GPUBuffer;
  upload: GPUBuffer;
  output: GPUTexture | null;
  outputView: GPUTextureView | null;
  scratch: GPUTexture | null;
  readback: { outBytes: GPUBuffer; staging: GPUBuffer } | null;
  uniformData: Uint32Array<ArrayBuffer>;
  uniform: GPUBuffer;
  convertParams: GPUBuffer;
  convertRgbaBindGroup: (pixels: GPUBuffer) => GPUBindGroup;
  convertPlanarBindGroup: GPUBindGroup | null;
  finalBindGroup: GPUBindGroup;
  transformedGroups: Map<number, GPUBindGroup>;
  convBindGroups: GPUBindGroup[];
}

interface WgslSrFrameResult {
  data: Uint8Array<ArrayBuffer>;
  width: number;
  height: number;
}

export class RealEsrganWgpuEngine {
  public readonly maxInputPixels: number;
  public readonly maxInputDim: number;
  private readonly transformedWeights = new Map<number, GPUBuffer>();
  private transformedPipeline: {
    full: GPUComputePipeline;
    partial: GPUComputePipeline | null;
    output: GPUComputePipeline | null;
  } | null = null;
  private readonly dense = convolutionShape(WORKGROUP_X, WORKGROUP_Y, 2);
  private readonly strip = convolutionShape(4, 8, 2);
  private readonly patch = convolutionShape(8, WORKGROUP_Y, 4);
  private convertRgbaPipeline: GPUComputePipeline | null = null;
  private convertPlanarPipeline: GPUComputePipeline | null = null;
  private texturePipeline: GPUComputePipeline | null = null;
  private finalPipeline: GPUComputePipeline | null = null;
  private readonly normalized: GPUBuffer;
  private readonly convLayout: GPUBindGroupLayout;
  private weightsBuffers: GPUBuffer[];
  private paramsBuffer: GPUBuffer;
  private config: SizeConfig | null = null;
  private previousConfig: SizeConfig | null = null;
  private clearedOutput: GPUTexture | null = null;
  private clearedCropKey: string | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private destroyed = false;

  private constructor(
    private readonly device: GPUDevice,
    weightsBuffers: GPUBuffer[],
    paramsBuffer: GPUBuffer,
    private readonly half: boolean,
  ) {
    const featureBytes = 64 * (half ? 2 : 4);
    const bindingBytes = device.limits?.maxStorageBufferBindingSize ?? 128 * 1024 * 1024;
    this.maxInputPixels = Math.min(MAX_INPUT_PIXELS, Math.floor(bindingBytes / featureBytes));
    this.maxInputDim = Math.min(MAX_INPUT_DIM, Math.floor((device.limits?.maxTextureDimension2D ?? 8192) / 4));
    this.normalized = device.createBuffer({
      label: 'wgpu-sr normalized bytes',
      size: 256 * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(this.normalized, 0, ensureByteToF32() as Float32Array<ArrayBuffer>);
    this.weightsBuffers = weightsBuffers;
    this.paramsBuffer = paramsBuffer;
    this.convLayout = device.createBindGroupLayout({
      label: 'wgpu-sr conv layout',
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform', hasDynamicOffset: true } },
      ],
    });
  }

  public static async create(
    device: GPUDevice,
    weightsArrayBuffer: ArrayBuffer,
  ): Promise<RealEsrganWgpuEngine | null> {
    try {
      const view = new DataView(weightsArrayBuffer);
      const magic = String.fromCharCode(...new Uint8Array(weightsArrayBuffer, 0, 4));
      if (magic !== 'WGSR') {
        log.debug('[wgpu-sr] weights magic mismatch');
        return null;
      }
      const weightCount = view.getUint32(4, true);
      const paramCount = view.getUint32(8, true);
      if (weightCount !== WGSL_SR_WEIGHT_F16_COUNT || paramCount !== WGSL_SR_PARAM_F32_COUNT) {
        log.debug('[wgpu-sr] weights count mismatch with generated metadata');
        return null;
      }
      const expectedBytes = 12 + weightCount * 2 + paramCount * 4;
      if (weightsArrayBuffer.byteLength !== expectedBytes) {
        log.debug('[wgpu-sr] weights size mismatch');
        return null;
      }
      const half = device.features.has('shader-f16');
      const weightsBuffers = WGSL_SR_LAYERS.map((layer, i) => {
        const nextOffset = i + 1 < WGSL_SR_LAYERS.length ? WGSL_SR_LAYERS[i + 1]!.weightOffset : weightCount;
        const count = nextOffset - layer.weightOffset;
        if (half) {
          const buffer = device.createBuffer({
            label: `wgpu-sr weights ${i}`,
            size: count * 2,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
          });
          device.queue.writeBuffer(buffer, 0, new Uint8Array(weightsArrayBuffer, 12 + layer.weightOffset * 2, count * 2));
          return buffer;
        }
        const slice = new DataView(weightsArrayBuffer, 12 + layer.weightOffset * 2, count * 2);
        const decoded = new Float32Array(count);
        for (let j = 0; j < count; j++) decoded[j] = slice.getFloat16(j * 2, true);
        const buffer = device.createBuffer({
          label: `wgpu-sr weights ${i}`,
          size: count * 4,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
        });
        device.queue.writeBuffer(buffer, 0, decoded);
        return buffer;
      });
      const paramsBuffer = device.createBuffer({
        label: 'wgpu-sr params',
        size: paramCount * 4,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
      device.queue.writeBuffer(paramsBuffer, 0, new Uint8Array(weightsArrayBuffer, 12 + weightCount * 2, paramCount * 4));
      const engine = new RealEsrganWgpuEngine(device, weightsBuffers, paramsBuffer, half);
      await Promise.all([
        engine.preparePipelines(),
        half && device.adapterInfo?.architecture === 'rdna-2' && typeof Float16Array !== 'undefined'
          ? engine.prepareWinograd(weightsArrayBuffer)
          : Promise.resolve(),
      ]);
      return engine;
    } catch (error) {
      log.debug('[wgpu-sr] engine creation failed', error);
      return null;
    }
  }

  private async prepareWinograd(data: ArrayBuffer): Promise<void> {
    try {
      const layout = this.device.createPipelineLayout({ bindGroupLayouts: [this.convLayout] });
      const compile = (partialTiles: boolean, activate = true) => this.device.createComputePipelineAsync({
        label: !activate ? 'wgpu-sr Winograd output' : partialTiles ? 'wgpu-sr Winograd edges' : 'wgpu-sr Winograd',
        layout,
        compute: {
          module: this.device.createShaderModule({ code: convHeader(true) + winogradMain(partialTiles, activate) }),
          entryPoint: 'main',
        },
      });
      const [full, partial, output] = await Promise.all([
        compile(false),
        compile(true).catch(() => null),
        compile(true, false).catch(() => null),
      ]);
      let cache = transformedWeightCache.get(data);
      if (!cache) {
        cache = new Map();
        transformedWeightCache.set(data, cache);
      }
      WGSL_SR_LAYERS.forEach((layer, index) => {
        if (layer.cin !== 64 || layer.cout % 8 !== 0) return;
        if (layer.slopeOffset < 0 && !output) return;
        let values = cache.get(index);
        if (!values) {
          values = transformKernels(new Float16Array(data, 12 + layer.weightOffset * 2, layer.cin * layer.cout * 9));
          cache.set(index, values);
        }
        const buffer = this.device.createBuffer({
          size: values.byteLength,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
        });
        this.transformedWeights.set(index, buffer);
        this.device.queue.writeBuffer(buffer, 0, values);
      });
      this.transformedPipeline = { full, partial, output };
    } catch (error) {
      for (const buffer of this.transformedWeights.values()) buffer.destroy();
      this.transformedWeights.clear();
      log.debug('[wgpu-sr] Winograd unavailable', error);
    }
  }

  private async preparePipelines(): Promise<void> {
    const coutGroupValues = [...new Set(WGSL_SR_LAYERS.map(layer => layer.cout / 4))];
    const layout = this.device.createPipelineLayout({ bindGroupLayouts: [this.convLayout] });
    const shapes = [this.dense, this.patch];
    if (this.half) shapes.push(this.strip);
    const convTasks: Promise<void>[] = [];
    for (const coutGroups of coutGroupValues) {
      for (const shape of shapes) {
        const label = `wgpu-sr conv ${coutGroups} groups, ${shape.groupX}x${shape.groupY}, ${shape.splits} splits`;
        const module = this.device.createShaderModule({ label, code: convWGSL(coutGroups, this.half, shape) });
        convTasks.push(this.device.createComputePipelineAsync({
          label, layout, compute: { module, entryPoint: 'main' },
        }).then(pipeline => { shape.pipelines.set(coutGroups, pipeline); }));
      }
    }
    const makeAuto = (label: string, code: string): Promise<GPUComputePipeline> => {
      const module = this.device.createShaderModule({ label, code });
      return this.device.createComputePipelineAsync({
        label,
        layout: 'auto',
        compute: { module, entryPoint: 'main' },
      });
    };
    const [convertRgba, convertPlanar, final, texture] = await Promise.all([
      makeAuto('wgpu-sr convert rgba', convertRgbaWGSL(this.half)),
      makeAuto('wgpu-sr convert planar', convertPlanarWGSL(this.half)),
      makeAuto('wgpu-sr final', finalWGSL(this.half, false)),
      makeAuto('wgpu-sr texture', finalWGSL(this.half, true)),
      ...convTasks,
    ]);
    this.convertRgbaPipeline = convertRgba;
    this.convertPlanarPipeline = convertPlanar;
    this.finalPipeline = final;
    this.texturePipeline = texture;
  }

  public runPlanar(planar: Float32Array, width: number, height: number): Promise<WgslSrFrameResult> {
    return this.enqueue(() => this.runFrameInner({ kind: 'planar', data: planar }, width, height));
  }

  public runRgba(rgba: Uint8Array, width: number, height: number): Promise<WgslSrFrameResult> {
    return this.enqueue(() => this.runFrameInner({ kind: 'rgba', data: rgba }, width, height));
  }

  private enqueue<T>(work: () => T | Promise<T>): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  public get supportsDenseQueue(): boolean {
    return !!this.transformedPipeline?.partial && !!this.transformedPipeline.output;
  }

  public async runTexture(
    pixels: GPUBuffer,
    output: GPUTexture,
    crop: ContentRect,
    changed: TextureUpdate,
    onSubmitted?: () => void,
  ): Promise<void> {
    const submitted = await this.enqueue(() => {
      this.dispatch(crop.width, crop.height, null, { pixels, output, crop, changed });
      const completion = this.device.queue.onSubmittedWorkDone();
      onSubmitted?.();
      return { completion };
    });
    return submitted.completion;
  }

  private async runFrameInner(
    input: { kind: 'planar'; data: Float32Array } | { kind: 'rgba'; data: Uint8Array },
    width: number,
    height: number,
  ): Promise<WgslSrFrameResult> {
    const { readback } = this.dispatch(width, height, input, null);
    const { staging } = readback!;
    await staging.mapAsync(GPUMapMode.READ);
    try {
      const data = new Uint8Array(staging.getMappedRange().slice(0));
      return { data, width: width * 4, height: height * 4 };
    } finally {
      staging.unmap();
    }
  }

  private copyPan(encoder: GPUCommandEncoder, config: SizeConfig, output: GPUTexture, pan: PanUpdate): void {
    const { reuse, dx, dy } = pan;
    config.scratch ??= this.device.createTexture({
      label: 'wgpu-sr pan scratch',
      size: [output.width, output.height],
      format: output.format,
      usage: GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST,
    });
    const size: GPUExtent3D = [reuse.width * 4, reuse.height * 4];
    const src = { x: (reuse.x + dx) * 4, y: (reuse.y + dy) * 4 };
    const dst = { x: reuse.x * 4, y: reuse.y * 4 };
    encoder.copyTextureToTexture({ texture: output, origin: src }, { texture: config.scratch }, size);
    encoder.copyTextureToTexture({ texture: config.scratch }, { texture: output, origin: dst }, size);
  }

  private dispatch(
    width: number,
    height: number,
    input: { kind: 'planar'; data: Float32Array } | { kind: 'rgba'; data: Uint8Array } | null,
    target: TextureTarget | null,
  ): SizeConfig {
    if (this.destroyed) throw new Error('wgpu-sr engine is destroyed');
    if (width <= 0 || height <= 0 || width > this.maxInputDim || height > this.maxInputDim
      || width * height > this.maxInputPixels) {
      throw new Error(`wgpu-sr frame ${width}x${height} exceeds engine limits`);
    }
    const config = this.configFor(width, height, target);
    const device = this.device;
    const crop = target?.crop ?? fullContentRect(width, height);
    const update = target?.changed ?? crop;
    const tileMode = width % 2 || height % 2 ? 'partial' : 'full';
    const changedPixels = 'x' in update ? update.width * update.height : 0;
    const dense = changedPixels >= width * height * WINOGRAD_FULL_COVERAGE;
    const largePatch = 'x' in update && changedPixels >= WINOGRAD_PATCH_PIXELS
      && Math.min(update.width, update.height) >= WINOGRAD_PATCH_SIDE;
    const transformed = config.featurePitch !== width && (dense || largePatch)
      ? this.transformedPipeline?.[tileMode] : null;
    const changed = transformed && dense ? crop : update;
    const radius = WGSL_SR_LAYERS.length;
    const outputRadius = transformed ? radius * 2 - 1 : radius;
    const params = new Uint32Array(UNIFORM_STRIDE_BYTES / 4);
    params.set([width, height, target ? target.output.width / 4 : width, 0, crop.x, crop.y,
      config.featurePitch, config.featureSize]);
    const region = writeRegions(params, 8, crop, changed, outputRadius);
    if (!target && input) device.queue.writeBuffer(config.upload, 0, input.data as BufferSource);
    device.queue.writeBuffer(config.convertParams, 0, params);
    const encoder = device.createCommandEncoder({ label: 'wgpu-sr frame' });
    const pan = 'regions' in changed ? changed.pan : 'reuse' in changed ? changed : null;
    if (target && pan) this.copyPan(encoder, config, target.output, pan);
    const fullFrame = target !== null && isFullFrame(crop, target.output.width / 4, target.output.height / 4);
    if (target && this.clearedOutput === target.output
      && (fullFrame || this.clearedCropKey !== contentRectKey(crop))) {
      this.clearedOutput = null;
      this.clearedCropKey = null;
    }
    if (target && config.outputView && !fullFrame
      && !pan && region.count === 1 && region.width === width && region.height === height) {
      const cropKey = contentRectKey(crop);
      if (this.clearedOutput !== target.output || this.clearedCropKey !== cropKey) {
        encoder.beginRenderPass({ colorAttachments: [{
          view: config.outputView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1],
        }] }).end();
        this.clearedOutput = target.output;
        this.clearedCropKey = cropKey;
      }
    }
    const pass = encoder.beginComputePass({ label: 'wgpu-sr frame' });
    const rgbaSource = target ? target.pixels : input?.kind === 'rgba' ? config.upload : null;
    pass.setPipeline(rgbaSource ? this.convertRgbaPipeline! : this.convertPlanarPipeline!);
    pass.setBindGroup(0, rgbaSource ? config.convertRgbaBindGroup(rgbaSource) : config.convertPlanarBindGroup);
    pass.dispatchWorkgroups(Math.ceil(width / WORKGROUP_X), Math.ceil(height / WORKGROUP_Y));
    const largeShape = this.half && pan?.dx ? this.strip : this.dense;
    WGSL_SR_LAYERS.forEach((layer, layerIndex) => {
      const group = transformed && config.transformedGroups.get(layerIndex);
      const pipeline = layer.slopeOffset < 0 ? this.transformedPipeline?.output : transformed;
      const margin = outputRadius + (radius - 1 - layerIndex) * (transformed ? 2 : 1);
      const offset = layerIndex * UNIFORM_STRIDE_BYTES;
      const regionOffset = offset / 4 + 8;
      if (pipeline && group && 'x' in changed) {
        const area = convolutionRegion(crop, changed, margin);
        const x = area.x & ~1;
        const y = area.y & ~1;
        const spatialCount = Math.ceil((area.x + area.width - x) / (WINOGRAD_WORKGROUP_WIDTH * 2));
        const channelCount = layer.cout / 8;
        config.uniformData[regionOffset] = x;
        config.uniformData[regionOffset + 1] = y;
        config.uniformData[regionOffset + 3] = channelCount;
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, group, [offset]);
        pass.dispatchWorkgroups(spatialCount * channelCount, Math.ceil((area.y + area.height - y) / 2), 1);
        return;
      }
      const area = writeRegions(config.uniformData, regionOffset, crop, changed, margin);
      const shape = area.width * area.height < PATCH_PIXEL_LIMIT ? this.patch : largeShape;
      pass.setPipeline(shape.pipelines.get(layer.cout / 4)!);
      pass.setBindGroup(0, config.convBindGroups[layerIndex], [offset]);
      pass.dispatchWorkgroups(
        Math.ceil(area.width / (shape.groupX * PIXELS_PER_THREAD)),
        Math.ceil(area.height / shape.groupY),
        shape.splits * area.count,
      );
    });
    device.queue.writeBuffer(config.uniform, 0, config.uniformData);
    pass.setPipeline(target ? this.texturePipeline! : this.finalPipeline!);
    pass.setBindGroup(0, config.finalBindGroup);
    pass.dispatchWorkgroups(Math.ceil(region.width / WORKGROUP_X), Math.ceil((region.height * 4) / WORKGROUP_Y), region.count);
    pass.end();
    if (config.readback) {
      const { outBytes, staging } = config.readback;
      encoder.copyBufferToBuffer(outBytes, 0, staging, 0, outBytes.size);
    }
    device.queue.submit([encoder.finish()]);
    return config;
  }

  private configMatches(config: SizeConfig | null, width: number, height: number, output: GPUTexture | null): boolean {
    return config !== null && config.width === width && config.height === height
      && config.output === output;
  }

  private configFor(width: number, height: number, target: TextureTarget | null): SizeConfig {
    const output = target?.output ?? null;
    if (this.configMatches(this.config, width, height, output)) return this.config!;
    if (this.configMatches(this.previousConfig, width, height, output)) {
      const reused = this.previousConfig!;
      this.previousConfig = this.config;
      this.config = reused;
      return reused;
    }
    const stale = this.previousConfig;
    this.previousConfig = this.config;
    this.config = this.buildConfig(width, height, target);
    if (stale) this.destroyConfig(stale);
    return this.config;
  }

  private destroyConfig(config: SizeConfig): void {
    config.scratch?.destroy();
    for (const buffer of [config.inputF16, config.featA, config.featB, config.uniform, config.convertParams]) {
      buffer.destroy();
    }
    if (config.readback) {
      config.upload.destroy();
      config.readback.outBytes.destroy();
      config.readback.staging.destroy();
    }
  }

  private buildConfig(width: number, height: number, target: TextureTarget | null): SizeConfig {
    const device = this.device;
    const pixels = width * height;
    const storage = (label: string, size: number): GPUBuffer => device.createBuffer({
      label,
      size,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    const elementBytes = this.half ? 2 : 4;
    const inputF16 = storage('wgpu-sr input f16', 4 * pixels * elementBytes);
    const paddedPitch = width + 2 + width % 2;
    const paddedSize = paddedPitch * (height + 2 + height % 2);
    const padded = target && this.transformedPipeline && pixels >= PATCH_PIXEL_LIMIT
      && paddedSize <= this.maxInputPixels;
    const featurePitch = padded ? paddedPitch : width;
    const featureSize = padded ? paddedSize : pixels;
    const featA = storage('wgpu-sr feat a', 64 * featureSize * elementBytes);
    const featB = storage('wgpu-sr feat b', 64 * featureSize * elementBytes);
    const upload = target?.pixels ?? storage('wgpu-sr upload', 12 * pixels);
    const readback = target ? null : {
      outBytes: device.createBuffer({
        label: 'wgpu-sr out bytes',
        size: 64 * pixels,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
      }),
      staging: device.createBuffer({
        label: 'wgpu-sr staging',
        size: 64 * pixels,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      }),
    };
    const uniform = device.createBuffer({
      label: 'wgpu-sr layer params',
      size: WGSL_SR_LAYERS.length * UNIFORM_STRIDE_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const strideWords = UNIFORM_STRIDE_BYTES / 4;
    const uniformData = new Uint32Array(WGSL_SR_LAYERS.length * strideWords);
    WGSL_SR_LAYERS.forEach((layer, i) => {
      const base = i * strideWords;
      uniformData[base] = width;
      uniformData[base + 1] = height;
      uniformData[base + 2] = Math.ceil(layer.cin / 4);
      uniformData[base + 4] = layer.biasOffset / 4;
      uniformData[base + 5] = layer.slopeOffset >= 0 ? layer.slopeOffset / 4 : 0;
      uniformData[base + 6] = featurePitch;
      uniformData[base + 7] = featureSize;
      uniformData[base + 3] = layer.slopeOffset >= 0 ? 1 : 0;
    });
    const convertParams = device.createBuffer({
      label: 'wgpu-sr convert params',
      size: UNIFORM_STRIDE_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const rangeOf = (buffer: GPUBuffer, elementBytes: number, channels: number): GPUBufferBinding => ({
      buffer,
      offset: 0,
      size: channels * (buffer === inputF16 ? pixels : featureSize) * elementBytes,
    });
    const transformedGroups = new Map<number, GPUBindGroup>();
    const convBindGroups = WGSL_SR_LAYERS.map((_layer, i) => {
      const isLast = i === WGSL_SR_LAYERS.length - 1;
      const src = i === 0
        ? rangeOf(inputF16, elementBytes, 4)
        : rangeOf(i % 2 === 1 ? featA : featB, elementBytes, 64);
      const dst = isLast
        ? rangeOf(featB, elementBytes, 48)
        : rangeOf(i % 2 === 0 ? featA : featB, elementBytes, 64);
      const bind = (buffer: GPUBuffer) => device.createBindGroup({
        label: `wgpu-sr conv bind ${i}`,
        layout: this.convLayout,
        entries: [
          { binding: 0, resource: src },
          { binding: 1, resource: { buffer } },
          { binding: 2, resource: { buffer: this.paramsBuffer } },
          { binding: 3, resource: dst },
          { binding: 4, resource: { buffer: uniform, size: UNIFORM_STRIDE_BYTES } },
        ],
      });
      const weights = this.transformedWeights.get(i);
      if (target && weights) transformedGroups.set(i, bind(weights));
      return bind(this.weightsBuffers[i]!);
    });
    const autoBind = (pipeline: GPUComputePipeline, entries: GPUBindGroupEntry[]): GPUBindGroup =>
      device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries });
    const rgbaGroups = new WeakMap<GPUBuffer, GPUBindGroup>();
    const convertRgbaBindGroup = (pixels: GPUBuffer): GPUBindGroup => {
      const cached = rgbaGroups.get(pixels);
      if (cached) return cached;
      const group = autoBind(this.convertRgbaPipeline!, [
        { binding: 0, resource: { buffer: pixels } },
        { binding: 1, resource: { buffer: inputF16 } },
        { binding: 2, resource: { buffer: convertParams } },
        { binding: 3, resource: { buffer: this.normalized } },
      ]);
      rgbaGroups.set(pixels, group);
      return group;
    };
    const convertPlanarBindGroup = target ? null : autoBind(this.convertPlanarPipeline as GPUComputePipeline, [
      { binding: 0, resource: { buffer: upload } },
      { binding: 1, resource: { buffer: inputF16 } },
      { binding: 2, resource: { buffer: convertParams } },
    ]);
    const outputView = target ? target.output.createView() : null;
    const finalBindGroup = autoBind(target ? this.texturePipeline! : this.finalPipeline!, [
      { binding: 0, resource: rangeOf(featB, elementBytes, 48) },
      { binding: 1, resource: rangeOf(inputF16, elementBytes, 4) },
      { binding: 2, resource: outputView ?? { buffer: readback!.outBytes } },
      { binding: 3, resource: { buffer: convertParams } },
    ]);
    return {
      width,
      height,
      featurePitch,
      featureSize,
      inputF16,
      featA,
      featB,
      upload,
      output: target?.output ?? null,
      outputView,
      scratch: null,
      readback,
      uniformData,
      uniform,
      convertParams,
      convertRgbaBindGroup,
      convertPlanarBindGroup,
      finalBindGroup,
      convBindGroups,
      transformedGroups,
    };
  }

  public destroy(): void {
    this.destroyed = true;
    if (this.config) this.destroyConfig(this.config);
    if (this.previousConfig) this.destroyConfig(this.previousConfig);
    this.config = null;
    this.previousConfig = null;
    this.clearedOutput = null;
    this.clearedCropKey = null;
    for (const buffer of this.weightsBuffers) buffer.destroy();
    for (const buffer of this.transformedWeights.values()) buffer.destroy();
    this.normalized.destroy();
    this.paramsBuffer.destroy();
  }
}
