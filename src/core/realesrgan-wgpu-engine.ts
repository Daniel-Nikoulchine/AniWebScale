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

function convWGSL(coutGroups: number, half: boolean): string {
  const ct = half ? 'vec4<f16>' : 'vec4f';
  const m4 = half ? 'mat4x4<f16>' : 'mat4x4<f32>';
  const zero = half ? 'vec4<f16>(0.0)' : 'vec4f(0.0)';
  const cvt = (expr: string): string => (half ? `f16(${expr})` : expr);
  const accDecls = Array.from({ length: coutGroups }, (_, i) => `  var acc${i} = ${zero};`).join('\n');
  const matDecls = Array.from({ length: coutGroups }, (_, i) => {
    const cols = [0, 1, 2, 3].map(col =>
      `${ct}(${[0, 1, 2, 3].map(row => `weights[wo${i} + ${col * 4 + row}u]`).join(', ')})`,
    ).join(', ');
    return `        let wo${i} = (u32(${i}) * p.cinGroups + icg) * 144u + tap * 16u;\n        let mat${i} = ${m4}(${cols});`;
  }).join('\n');
  const accAdds = Array.from({ length: coutGroups }, (_, i) => `        acc${i} += mat${i} * v;`).join('\n');
  const stores = Array.from({ length: coutGroups }, (_, i) => {
    const oc = i * 4;
    return `  {
    var r${i} = acc${i} + ${ct}(${cvt(`params32[p.biasOffset + ${oc}u]`)}, ${cvt(`params32[p.biasOffset + ${oc + 1}u]`)}, ${cvt(`params32[p.biasOffset + ${oc + 2}u]`)}, ${cvt(`params32[p.biasOffset + ${oc + 3}u]`)});
    if ((p.flags & 1u) != 0u) {
      let s${i} = ${ct}(${cvt(`params32[p.slopeOffset + ${oc}u]`)}, ${cvt(`params32[p.slopeOffset + ${oc + 1}u]`)}, ${cvt(`params32[p.slopeOffset + ${oc + 2}u]`)}, ${cvt(`params32[p.slopeOffset + ${oc + 3}u]`)});
      r${i} = select(r${i} * s${i}, r${i}, r${i} >= ${zero});
    }
    let dst${i} = ${oc} * hw + y * w + x;
    outp[dst${i}] = r${i}.x;
    outp[dst${i} + hw] = r${i}.y;
    outp[dst${i} + 2 * hw] = r${i}.z;
    outp[dst${i} + 3 * hw] = r${i}.w;
  }`;
  }).join('\n');
  return `${half ? 'enable f16;\n' : ''}struct Params {
  width: u32, height: u32, cinGroups: u32, coutGroups: u32,
  biasOffset: u32, slopeOffset: u32, flags: u32, pad: u32,
}
@group(0) @binding(0) var<storage, read> inp: array<${half ? 'f16' : 'f32'}>;
@group(0) @binding(1) var<storage, read> weights: array<${half ? 'f16' : 'f32'}>;
@group(0) @binding(2) var<storage, read> params32: array<f32>;
@group(0) @binding(3) var<storage, read_write> outp: array<${half ? 'f16' : 'f32'}>;
@group(0) @binding(4) var<uniform> p: Params;
@compute @workgroup_size(${WORKGROUP_X}, ${WORKGROUP_Y})
fn main(@builtin(global_invocation_id) gid: vec3u) {
  if (gid.x >= p.width || gid.y >= p.height) { return; }
  let x = i32(gid.x);
  let y = i32(gid.y);
  let w = i32(p.width);
  let h = i32(p.height);
  let hw = w * h;
${accDecls}
  for (var icg = 0u; icg < p.cinGroups; icg++) {
    let ic0 = i32(icg * 4u);
    for (var ty = -1; ty <= 1; ty++) {
      let yy = y + ty;
      for (var tx = -1; tx <= 1; tx++) {
        let xx = x + tx;
        var v = ${zero};
        if (xx >= 0 && yy >= 0 && xx < w && yy < h) {
          let base = yy * w + xx;
          v = ${ct}(inp[ic0 * hw + base], inp[(ic0 + 1) * hw + base], inp[(ic0 + 2) * hw + base], inp[(ic0 + 3) * hw + base]);
        }
        let tap = u32((ty + 1) * 3 + (tx + 1));
${matDecls}
${accAdds}
      }
    }
  }
${stores}
}
`;
}

function convertRgbaWGSL(half: boolean): string {
  const t = half ? 'f16' : 'f32';
  return `${half ? 'enable f16;\n' : ''}struct Params { width: u32, height: u32, pad0: u32, pad1: u32 }
@group(0) @binding(0) var<storage, read> src: array<u32>;
@group(0) @binding(1) var<storage, read_write> dst: array<${t}>;
@group(0) @binding(2) var<uniform> p: Params;
@compute @workgroup_size(16, 4)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  if (gid.x >= p.width || gid.y >= p.height) { return; }
  let idx = gid.y * p.width + gid.x;
  let px = src[idx];
  let hw = i32(p.width * p.height);
  let base = i32(idx);
  dst[base] = ${t}(f32(px & 255u) * (1.0 / 255.0));
  dst[hw + base] = ${t}(f32((px >> 8u) & 255u) * (1.0 / 255.0));
  dst[2 * hw + base] = ${t}(f32((px >> 16u) & 255u) * (1.0 / 255.0));
  dst[3 * hw + base] = ${t}(0.0);
}
`;
}

function convertPlanarWGSL(half: boolean): string {
  const t = half ? 'f16' : 'f32';
  return `${half ? 'enable f16;\n' : ''}struct Params { width: u32, height: u32, pad0: u32, pad1: u32 }
@group(0) @binding(0) var<storage, read> src: array<f32>;
@group(0) @binding(1) var<storage, read_write> dst: array<${t}>;
@group(0) @binding(2) var<uniform> p: Params;
@compute @workgroup_size(16, 4)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  if (gid.x >= p.width || gid.y >= p.height) { return; }
  let idx = i32(gid.y * p.width + gid.x);
  let hw = i32(p.width * p.height);
  dst[idx] = ${t}(src[idx]);
  dst[hw + idx] = ${t}(src[hw + idx]);
  dst[2 * hw + idx] = ${t}(src[2 * hw + idx]);
  dst[3 * hw + idx] = ${t}(0.0);
}
`;
}

function finalWGSL(half: boolean): string {
  const t = half ? 'f16' : 'f32';
  return `${half ? 'enable f16;\n' : ''}struct Params { width: u32, height: u32, pad0: u32, pad1: u32 }
@group(0) @binding(0) var<storage, read> depth: array<${t}>;
@group(0) @binding(1) var<storage, read> inp3: array<${t}>;
@group(0) @binding(2) var<storage, read_write> outBytes: array<u32>;
@group(0) @binding(3) var<uniform> p: Params;
@compute @workgroup_size(16, 4)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let outW = p.width * 4u;
  let outH = p.height * 4u;
  if (gid.x >= outW || gid.y >= outH) { return; }
  let sx = i32(gid.x >> 2u);
  let sy = i32(gid.y >> 2u);
  let sub = i32((gid.y & 3u) * 4u + (gid.x & 3u));
  let hw = i32(p.width * p.height);
  let base = sy * i32(p.width) + sx;
  var word = 255u << 24u;
  for (var c = 0; c < 3; c++) {
    let sr = f32(depth[(c * 16 + sub) * hw + base]);
    let low = f32(inp3[c * hw + base]);
    let v = clamp(sr + low, 0.0, 1.0);
    word |= u32(v * 255.0 + 0.5) << u32(c * 8);
  }
  outBytes[gid.y * outW + gid.x] = word;
}
`;
}

interface SizeConfig {
  width: number;
  height: number;
  inputF16: GPUBuffer;
  featA: GPUBuffer;
  featB: GPUBuffer;
  upload: GPUBuffer;
  outBytes: GPUBuffer;
  staging: GPUBuffer;
  uniform: GPUBuffer;
  convertParams: GPUBuffer;
  convertRgbaBindGroup: GPUBindGroup;
  convertPlanarBindGroup: GPUBindGroup;
  finalBindGroup: GPUBindGroup;
  convBindGroups: GPUBindGroup[];
}

export interface WgslSrFrameResult {
  data: Uint8Array<ArrayBuffer>;
  width: number;
  height: number;
}

export class RealEsrganWgpuEngine {
  private readonly pipelinesByCoutGroups = new Map<number, GPUComputePipeline>();
  private convertRgbaPipeline: GPUComputePipeline | null = null;
  private convertPlanarPipeline: GPUComputePipeline | null = null;
  private finalPipeline: GPUComputePipeline | null = null;
  private readonly convLayout: GPUBindGroupLayout;
  private weightsBuffers: GPUBuffer[];
  private paramsBuffer: GPUBuffer;
  private config: SizeConfig | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private destroyed = false;

  private constructor(
    private readonly device: GPUDevice,
    weightsBuffers: GPUBuffer[],
    paramsBuffer: GPUBuffer,
    private readonly half: boolean,
  ) {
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
      await engine.preparePipelines();
      return engine;
    } catch (error) {
      log.debug('[wgpu-sr] engine creation failed', error);
      return null;
    }
  }

  private async preparePipelines(): Promise<void> {
    const coutGroupValues = [...new Set(WGSL_SR_LAYERS.map(layer => layer.cout / 4))];
    for (const coutGroups of coutGroupValues) {
      const module = this.device.createShaderModule({
        label: `wgpu-sr conv ${coutGroups}`,
        code: convWGSL(coutGroups, this.half),
      });
      const pipeline = await this.device.createComputePipelineAsync({
        label: `wgpu-sr conv ${coutGroups}`,
        layout: this.device.createPipelineLayout({ bindGroupLayouts: [this.convLayout] }),
        compute: { module, entryPoint: 'main' },
      });
      this.pipelinesByCoutGroups.set(coutGroups, pipeline);
    }
    const makeAuto = async (label: string, code: string): Promise<GPUComputePipeline> => {
      const module = this.device.createShaderModule({ label, code });
      return this.device.createComputePipelineAsync({
        label,
        layout: 'auto',
        compute: { module, entryPoint: 'main' },
      });
    };
    this.convertRgbaPipeline = await makeAuto('wgpu-sr convert rgba', convertRgbaWGSL(this.half));
    this.convertPlanarPipeline = await makeAuto('wgpu-sr convert planar', convertPlanarWGSL(this.half));
    this.finalPipeline = await makeAuto('wgpu-sr final', finalWGSL(this.half));
  }

  public runRgba(rgba: Uint8Array, width: number, height: number): Promise<WgslSrFrameResult> {
    return this.enqueue(() => this.runFrameInner(rgba, null, width, height));
  }

  public runPlanar(planar: Float32Array, width: number, height: number): Promise<WgslSrFrameResult> {
    return this.enqueue(() => this.runFrameInner(null, planar, width, height));
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  private async runFrameInner(
    rgba: Uint8Array | null,
    planar: Float32Array | null,
    width: number,
    height: number,
  ): Promise<WgslSrFrameResult> {
    if (this.destroyed) throw new Error('wgpu-sr engine is destroyed');
    if (width <= 0 || height <= 0 || width > MAX_INPUT_DIM || height > MAX_INPUT_DIM
      || width * height > MAX_INPUT_PIXELS) {
      throw new Error(`wgpu-sr frame ${width}x${height} exceeds engine limits`);
    }
    const config = this.configFor(width, height);
    const device = this.device;
    device.queue.writeBuffer(config.upload, 0, (rgba ?? planar) as BufferSource);
    const encoder = device.createCommandEncoder({ label: 'wgpu-sr frame' });
    const pass = encoder.beginComputePass({ label: 'wgpu-sr frame' });
    pass.setPipeline((rgba ? this.convertRgbaPipeline : this.convertPlanarPipeline) as GPUComputePipeline);
    pass.setBindGroup(0, rgba ? config.convertRgbaBindGroup : config.convertPlanarBindGroup);
    pass.dispatchWorkgroups(Math.ceil(width / WORKGROUP_X), Math.ceil(height / WORKGROUP_Y));
    WGSL_SR_LAYERS.forEach((layer, layerIndex) => {
      pass.setPipeline(this.pipelinesByCoutGroups.get(layer.cout / 4) as GPUComputePipeline);
      pass.setBindGroup(0, config.convBindGroups[layerIndex] as GPUBindGroup, [layerIndex * UNIFORM_STRIDE_BYTES]);
      pass.dispatchWorkgroups(Math.ceil(width / WORKGROUP_X), Math.ceil(height / WORKGROUP_Y));
    });
    pass.setPipeline(this.finalPipeline as GPUComputePipeline);
    pass.setBindGroup(0, config.finalBindGroup);
    pass.dispatchWorkgroups(Math.ceil((width * 4) / WORKGROUP_X), Math.ceil((height * 4) / WORKGROUP_Y));
    pass.end();
    encoder.copyBufferToBuffer(config.outBytes, 0, config.staging, 0, config.outBytes.size);
    device.queue.submit([encoder.finish()]);
    await config.staging.mapAsync(GPUMapMode.READ);
    const data = new Uint8Array(config.staging.getMappedRange().slice(0));
    config.staging.unmap();
    return { data, width: width * 4, height: height * 4 };
  }

  private configFor(width: number, height: number): SizeConfig {
    if (this.config && this.config.width === width && this.config.height === height) return this.config;
    if (this.config) this.destroyConfig(this.config);
    this.config = this.buildConfig(width, height);
    return this.config;
  }

  private destroyConfig(config: SizeConfig): void {
    for (const buffer of [config.inputF16, config.featA, config.featB, config.upload, config.outBytes, config.staging, config.uniform, config.convertParams]) {
      buffer.destroy();
    }
  }

  private buildConfig(width: number, height: number): SizeConfig {
    const device = this.device;
    const pixels = width * height;
    const storage = (label: string, size: number): GPUBuffer => device.createBuffer({
      label,
      size,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    const elementBytes = this.half ? 2 : 4;
    const inputF16 = storage('wgpu-sr input f16', 4 * pixels * elementBytes);
    const featA = storage('wgpu-sr feat a', 64 * pixels * elementBytes);
    const featB = storage('wgpu-sr feat b', 64 * pixels * elementBytes);
    const upload = storage('wgpu-sr upload', 12 * pixels);
    const outBytes = device.createBuffer({
      label: 'wgpu-sr out bytes',
      size: 64 * pixels,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
    });
    const staging = device.createBuffer({
      label: 'wgpu-sr staging',
      size: 64 * pixels,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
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
      uniformData[base + 3] = layer.cout / 4;
      uniformData[base + 4] = layer.biasOffset;
      uniformData[base + 5] = layer.slopeOffset >= 0 ? layer.slopeOffset : 0;
      uniformData[base + 6] = layer.slopeOffset >= 0 ? 1 : 0;
    });
    device.queue.writeBuffer(uniform, 0, uniformData);
    const convertParams = device.createBuffer({
      label: 'wgpu-sr convert params',
      size: 32,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(convertParams, 0, new Uint32Array([width, height, 0, 0, 0, 0, 0, 0]));
    const rangeOf = (buffer: GPUBuffer, elementBytes: number, channels: number): GPUBufferBinding => ({
      buffer,
      offset: 0,
      size: channels * pixels * elementBytes,
    });
    const convBindGroups = WGSL_SR_LAYERS.map((_layer, i) => {
      const isLast = i === WGSL_SR_LAYERS.length - 1;
      const src = i === 0
        ? rangeOf(inputF16, elementBytes, 4)
        : rangeOf(i % 2 === 1 ? featA : featB, elementBytes, 64);
      const dst = isLast
        ? rangeOf(featB, elementBytes, 48)
        : rangeOf(i % 2 === 0 ? featA : featB, elementBytes, 64);
      return device.createBindGroup({
        label: `wgpu-sr conv bind ${i}`,
        layout: this.convLayout,
        entries: [
          { binding: 0, resource: src },
          { binding: 1, resource: { buffer: this.weightsBuffers[i] as GPUBuffer } },
          { binding: 2, resource: { buffer: this.paramsBuffer } },
          { binding: 3, resource: dst },
          { binding: 4, resource: { buffer: uniform, size: 32 } },
        ],
      });
    });
    const autoBind = (pipeline: GPUComputePipeline, entries: GPUBindGroupEntry[]): GPUBindGroup =>
      device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries });
    const convertRgbaBindGroup = autoBind(this.convertRgbaPipeline as GPUComputePipeline, [
      { binding: 0, resource: { buffer: upload } },
      { binding: 1, resource: { buffer: inputF16 } },
      { binding: 2, resource: { buffer: convertParams } },
    ]);
    const convertPlanarBindGroup = autoBind(this.convertPlanarPipeline as GPUComputePipeline, [
      { binding: 0, resource: { buffer: upload } },
      { binding: 1, resource: { buffer: inputF16 } },
      { binding: 2, resource: { buffer: convertParams } },
    ]);
    const finalBindGroup = autoBind(this.finalPipeline as GPUComputePipeline, [
      { binding: 0, resource: rangeOf(featB, elementBytes, 48) },
      { binding: 1, resource: rangeOf(inputF16, elementBytes, 3) },
      { binding: 2, resource: { buffer: outBytes } },
      { binding: 3, resource: { buffer: convertParams } },
    ]);
    return {
      width,
      height,
      inputF16,
      featA,
      featB,
      upload,
      outBytes,
      staging,
      uniform,
      convertParams,
      convertRgbaBindGroup,
      convertPlanarBindGroup,
      finalBindGroup,
      convBindGroups,
    };
  }

  public destroy(): void {
    this.destroyed = true;
    if (this.config) this.destroyConfig(this.config);
    this.config = null;
    for (const buffer of this.weightsBuffers) buffer.destroy();
    this.paramsBuffer.destroy();
  }
}
