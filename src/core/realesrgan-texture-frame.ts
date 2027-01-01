import {
  fullContentRect,
  isFullFrame,
  LETTERBOX_BYTE_THRESHOLD,
  LetterboxTracker,
  rectCovers,
  rectEquals,
  type ContentRect,
} from '../shared/realesrgan-letterbox';
import { intersectChange, planRegions, type TextureUpdate } from '../shared/realesrgan-regions';
import { planPan } from '../shared/realesrgan-pan';
import type { PipelineGpuDevice } from './pipeline-types';

const DENSE_SCAN_THRESHOLD = 30;
const DENSE_BURST = 4;
const GRID = 8;
const CHANGE_OFFSET = 10;
const REPAIR_OFFSET = CHANGE_OFFSET + GRID * GRID * 4;
const BOUNDS_WORDS = REPAIR_OFFSET + GRID * GRID * 4;
const BOUNDS_BYTES = BOUNDS_WORDS * 4;
const SEARCH_RADIUS = 16;
function scanWGSL(direct: boolean): string {
  return `
@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var<storage, read_write> pixels: array<u32>;
@group(0) @binding(2) var<storage, read_write> bounds: array<atomic<u32>, ${BOUNDS_WORDS}>;
@group(0) @binding(3) var<storage, read> previous: array<u32>;
@group(0) @binding(4) var sourceSampler: sampler;
@group(0) @binding(5) var<uniform> frameSize: vec2u;

fn displacement(code: u32) -> vec2i {
  if (code == 0u) { return vec2i(0); }
  let candidate = ${4 * SEARCH_RADIUS}u - code;
  let distance = i32(candidate / 4u + 1u);
  let shift = select(distance, -distance, (candidate & 1u) != 0u);
  return select(vec2i(shift, 0), vec2i(0, shift), (candidate & 2u) != 0u);
}

fn rgbAt(pos: vec2u) -> u32 {
  ${direct
    ? `if (frameSize.x == 0u) {
    return pack4x8unorm(vec4f(textureSampleLevel(source, sourceSampler, vec2f(0.0), 0.0).rgb, 1.0));
  }
  return pack4x8unorm(vec4f(textureLoad(source, vec2i(pos), 0).rgb, 1.0));`
    : `let uv = (vec2f(pos) + vec2f(0.5)) / vec2f(frameSize);
  return pack4x8unorm(vec4f(textureSampleLevel(source, sourceSampler, uv, 0.0).rgb, 1.0));`}
}

@compute @workgroup_size(${4 * SEARCH_RADIUS})
fn search(@builtin(local_invocation_index) lane: u32) {
  let size = frameSize;
  if (any(size <= vec2u(${2 * SEARCH_RADIUS}u))) { return; }
  let code = ${4 * SEARCH_RADIUS}u - lane;
  let delta = displacement(code);
  var misses = 0u;
  for (var i = 0u; i < 64u; i++) {
    let grid = vec2u(i % 8u, i / 8u);
    let pos = ${SEARCH_RADIUS}u + (grid * 2u + 1u) * (size - ${2 * SEARCH_RADIUS}u) / 16u;
    let old = vec2u(vec2i(pos) + delta);
    if (rgbAt(pos) != previous[old.y * size.x + old.x]) {
      misses++;
      if (misses > 8u) { return; }
    }
  }
  atomicMax(&bounds[8], ((64u - misses) << 8u) | code);
}

@compute @workgroup_size(16, 4)
fn pack(@builtin(global_invocation_id) id: vec3u) {
  let size = frameSize;
  if (all(id.xy < size)) {
    pixels[id.y * size.x + id.x] = rgbAt(id.xy);
  }
}

fn includeRect(offset: u32, lo: vec2u, hi: vec2u, size: vec2u) {
  if (hi.x == 0u) { return; }
  atomicMax(&bounds[offset], size.x - lo.x);
  atomicMax(&bounds[offset + 1u], size.y - lo.y);
  atomicMax(&bounds[offset + 2u], hi.x);
  atomicMax(&bounds[offset + 3u], hi.y);
}

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let size = frameSize;
  let delta = displacement(atomicLoad(&bounds[8]) & 255u);
  var repairStart = size;
  var repairEnd = vec2u(0u);
  var first = size;
  var last = vec2u(0u);
  var start = size;
  var end = vec2u(0u);
  for (var y = 0u; y < 4u; y++) {
    for (var x = 0u; x < 4u; x++) {
      let pos = id.xy * 4u + vec2u(x, y);
      if (any(pos >= size)) { continue; }
      let word = rgbAt(pos);
      let index = pos.y * size.x + pos.x;
      pixels[index] = word;
      if (previous[index] != word) {
        first = min(first, pos);
        last = max(last, pos + 1u);
      }
      if (any(delta != vec2i(0))) {
        let old = vec2u(vec2i(pos) + delta);
        if (all(old < size) && previous[old.y * size.x + old.x] != word) {
          repairStart = min(repairStart, pos);
          repairEnd = max(repairEnd, pos + 1u);
        }
      }
      if (any(unpack4x8unorm(word).rgb > vec3f(${LETTERBOX_BYTE_THRESHOLD}.5 / 255.0))) {
        start = min(start, pos);
        end = max(end, pos + 1u);
      }
    }
  }
  let cell = id.xy * ${4 * GRID}u / size;
  let offset = (cell.y * ${GRID}u + cell.x) * 4u;
  if (repairEnd.x != 0u) {
    atomicStore(&bounds[9], 1u);
    includeRect(${REPAIR_OFFSET}u + offset, repairStart, repairEnd, size);
  }
  includeRect(${CHANGE_OFFSET}u + offset, first, last, size);
  includeRect(0u, first, last, size);
  includeRect(4u, start, end, size);
}
`;
}

function decodeRect(words: Uint32Array, offset: number, width: number, height: number): ContentRect | null {
  if (!words[offset + 2]) return null;
  const x = width - words[offset]!;
  const y = height - words[offset + 1]!;
  return { x, y, width: words[offset + 2]! - x, height: words[offset + 3]! - y };
}

export class RealEsrganTextureFrame {
  static readonly readbackBytes = BOUNDS_BYTES;
  private readonly bounds: GPUBuffer;
  private readonly frameSize: GPUBuffer;
  private readonly inferenceWidth: number;
  private readonly inferenceHeight: number;
  private readonly search: GPUComputePipeline;
  private readonly pipeline: GPUComputePipeline;
  private readonly pack: GPUComputePipeline | null;
  private readonly frames: {
    pixels: GPUBuffer;
    searchGroup: GPUBindGroup;
    group: GPUBindGroup;
    packGroup: GPUBindGroup | null;
  }[];
  private current = 1;

  get pixels(): GPUBuffer {
    return this.frames[this.current]!.pixels;
  }

  private denseScans = 0;
  private remaining = 0;
  private readonly tracker = new LetterboxTracker();
  private presented: ContentRect | null = null;
  private readonly cells: ContentRect[] = [];

  constructor(
    device: PipelineGpuDevice,
    source: GPUTexture,
    denseQueue = false,
    inferenceWidth = source.width,
    inferenceHeight = source.height,
  ) {
    this.inferenceWidth = inferenceWidth;
    this.inferenceHeight = inferenceHeight;
    const history = [0, 1].map(index => device.createBuffer({
      label: `RealESRGAN packed RGB ${index}`,
      size: inferenceWidth * inferenceHeight * 4,
      usage: GPUBufferUsage.STORAGE,
    }));
    this.bounds = device.createBuffer({
      label: 'RealESRGAN change and content bounds',
      size: BOUNDS_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
    });
    this.frameSize = device.createBuffer({
      label: 'RealESRGAN scan frame size',
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(this.frameSize, 0, new Uint32Array([inferenceWidth, inferenceHeight, 0, 0]));
    const direct = inferenceWidth === source.width && inferenceHeight === source.height;
    const module = device.createShaderModule({ code: scanWGSL(direct) });
    this.pack = denseQueue ? device.createComputePipeline({
      label: 'RealESRGAN pack', layout: 'auto', compute: { module, entryPoint: 'pack' },
    }) : null;
    this.search = device.createComputePipeline({
      label: 'RealESRGAN pan search', layout: 'auto', compute: { module, entryPoint: 'search' },
    });
    this.pipeline = device.createComputePipeline({
      label: 'RealESRGAN scan', layout: 'auto', compute: { module, entryPoint: 'main' },
    });
    const view = { binding: 0, resource: source.createView() };
    const sampler = { binding: 4, resource: device.createSampler({ minFilter: 'linear', magFilter: 'linear' }) };
    const sizeBinding = { binding: 5, resource: { buffer: this.frameSize } };
    this.frames = history.map((pixels, index) => {
      const destination = { binding: 1, resource: { buffer: pixels } };
      const entries = [
        view,
        { binding: 2, resource: { buffer: this.bounds } },
        { binding: 3, resource: { buffer: history[1 - index]! } },
        sampler,
        sizeBinding,
      ];
      return {
        pixels,
        searchGroup: device.createBindGroup({ layout: this.search.getBindGroupLayout(0), entries }),
        group: device.createBindGroup({
          layout: this.pipeline.getBindGroupLayout(0), entries: [...entries, destination],
        }),
        packGroup: this.pack ? device.createBindGroup({
          layout: this.pack.getBindGroupLayout(0), entries: [view, destination, sampler, sizeBinding],
        }) : null,
      };
    });
  }

  encode(encoder: GPUCommandEncoder, staging: GPUBuffer): boolean {
    this.current = 1 - this.current;
    const frame = this.frames[this.current]!;
    if (this.remaining && this.pack && frame.packGroup && !this.tracker.detectionDue) {
      this.remaining--;
      this.tracker.poll();
      const pass = encoder.beginComputePass({ label: 'RealESRGAN pack' });
      pass.setPipeline(this.pack);
      pass.setBindGroup(0, frame.packGroup);
      pass.dispatchWorkgroups(Math.ceil(this.inferenceWidth / 16), Math.ceil(this.inferenceHeight / 4));
      pass.end();
      return true;
    }
    encoder.clearBuffer(this.bounds);
    const pass = encoder.beginComputePass({ label: 'RealESRGAN scan' });
    pass.setPipeline(this.search);
    pass.setBindGroup(0, frame.searchGroup);
    pass.dispatchWorkgroups(1);
    pass.setPipeline(this.pipeline);
    pass.setBindGroup(0, frame.group);
    pass.dispatchWorkgroups(Math.ceil(this.inferenceWidth / 32), Math.ceil(this.inferenceHeight / 32));
    pass.end();
    encoder.copyBufferToBuffer(this.bounds, 0, staging, 0, BOUNDS_BYTES);
    return false;
  }

  plan(words: Uint32Array): { crop: ContentRect; changed: TextureUpdate } | null {
    const plan = this.decodePlan(words);
    const width = this.inferenceWidth;
    const height = this.inferenceHeight;
    const dense = plan && isFullFrame(plan.crop, width, height) && 'x' in plan.changed
      && plan.changed.width * plan.changed.height >= width * height * 0.75;
    this.denseScans = dense ? this.denseScans + 1 : 0;
    this.remaining = this.denseScans >= DENSE_SCAN_THRESHOLD ? DENSE_BURST : 0;
    return plan;
  }

  private decodePlan(words: Uint32Array): { crop: ContentRect; changed: TextureUpdate } | null {
    const width = this.inferenceWidth;
    const height = this.inferenceHeight;
    const content = decodeRect(words, 4, width, height);
    let crop = this.tracker.current(width, height);
    if (content && !rectCovers(crop, content)) {
      crop = this.tracker.expand(content, width, height);
    }
    if (this.tracker.poll()) {
      crop = this.tracker.observe(content ?? fullContentRect(width, height), width, height);
    }
    if (!this.presented || !rectEquals(this.presented, crop)) return { crop, changed: crop };
    const changed = decodeRect(words, 0, width, height);
    if (!changed) return null;
    const area = intersectChange(changed, crop);
    if (!area) return null;
    const code = words[8]! & 255;
    const candidate = 4 * SEARCH_RADIUS - code;
    const shift = (1 + (candidate >> 2)) * (candidate & 1 ? -1 : 1);
    const pan = code && area.width > crop.width / 2 && area.height > crop.height / 2
      ? planPan(crop, candidate & 2 ? 0 : shift, candidate & 2 ? shift : 0)
      : null;
    if (pan && !words[9]) return { crop, changed: pan };
    if (area.width * area.height < 4096 || words.length < BOUNDS_WORDS) return { crop, changed: area };
    const start = pan ? REPAIR_OFFSET : CHANGE_OFFSET;
    let count = 0;
    for (let i = start; i < start + GRID * GRID * 4; i += 4) {
      if (!words[i + 2]) continue;
      const x = width - words[i]!;
      const y = height - words[i + 1]!;
      const cell = this.cells[count] ?? { x: 0, y: 0, width: 0, height: 0 };
      cell.x = x;
      cell.y = y;
      cell.width = words[i + 2]! - x;
      cell.height = words[i + 3]! - y;
      this.cells[count] = cell;
      count += 1;
    }
    this.cells.length = count;
    return { crop, changed: planRegions(crop, area, this.cells, pan) };
  }

  markPresented(crop: ContentRect | null): void {
    if (!crop) {
      this.denseScans = 0;
      this.remaining = 0;
    }
    this.presented = crop;
  }

  destroy(): void {
    for (const frame of this.frames) frame.pixels.destroy();
    this.bounds.destroy();
    this.frameSize.destroy();
  }
}
