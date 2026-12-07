import type { FrameGenerationHistory } from './frame-generation';

const fullscreenQuadWGSL = `
struct VertexOutput {
  @builtin(position) position: vec4f,
  @location(0) uv: vec2f,
}

@vertex
fn vertexMain(@builtin(vertex_index) index: u32) -> VertexOutput {
  const positions = array(
    vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0),
    vec2f(-1.0, 1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0)
  );
  const uvs = array(
    vec2f(0.0, 1.0), vec2f(1.0, 1.0), vec2f(0.0, 0.0),
    vec2f(0.0, 0.0), vec2f(1.0, 1.0), vec2f(1.0, 0.0)
  );
  var output: VertexOutput;
  output.position = vec4f(positions[index], 0.0, 1.0);
  output.uv = uvs[index];
  return output;
}
`;

const adaptivePresentationWGSL = `
@group(0) @binding(0) var sourceSampler: sampler;
@group(0) @binding(1) var previousTexture: texture_2d<f32>;
@group(0) @binding(2) var currentTexture: texture_2d<f32>;
@group(0) @binding(3) var<uniform> interpolationFactor: vec4f;

fn catmullRomWeight(value: f32) -> f32 {
  let x = abs(value);
  if (x < 1.0) {
    return 1.5 * x * x * x - 2.5 * x * x + 1.0;
  }
  if (x < 2.0) {
    return -0.5 * x * x * x + 2.5 * x * x - 4.0 * x + 2.0;
  }
  return 0.0;
}

fn sampleCurrentCatmullRom(uv: vec2f, dimensions: vec2f) -> vec4f {
  let texelPosition = uv * dimensions - vec2f(0.5);
  let base = floor(texelPosition);
  let fraction = texelPosition - base;
  var accumulated = vec4f(0.0);
  var weightSum = 0.0;

  for (var y: i32 = -1; y <= 2; y += 1) {
    for (var x: i32 = -1; x <= 2; x += 1) {
      let offset = vec2f(f32(x), f32(y));
      let weight = catmullRomWeight(offset.x - fraction.x)
        * catmullRomWeight(offset.y - fraction.y);
      let sampleUv = (base + offset + vec2f(0.5)) / dimensions;
      accumulated += textureSampleLevel(currentTexture, sourceSampler, sampleUv, 0.0) * weight;
      weightSum += weight;
    }
  }

  return accumulated / max(weightSum, 0.00001);
}

fn sampleCurrentAdaptiveArea(uv: vec2f, dimensions: vec2f, footprint: vec2f) -> vec4f {
  let countX = select(1u, u32(clamp(ceil(footprint.x * 2.0), 2.0, 8.0)), footprint.x > 1.05);
  let countY = select(1u, u32(clamp(ceil(footprint.y * 2.0), 2.0, 8.0)), footprint.y > 1.05);
  var accumulated = vec4f(0.0);
  for (var y: u32 = 0u; y < 8u; y += 1u) {
    if (y >= countY) { continue; }
    let offsetY = ((f32(y) + 0.5) / f32(countY) - 0.5) * footprint.y;
    for (var x: u32 = 0u; x < 8u; x += 1u) {
      if (x >= countX) { continue; }
      let offsetX = ((f32(x) + 0.5) / f32(countX) - 0.5) * footprint.x;
      accumulated += textureSampleLevel(
        currentTexture,
        sourceSampler,
        uv + vec2f(offsetX, offsetY) / dimensions,
        0.0,
      );
    }
  }
  return accumulated / f32(countX * countY);
}

fn samplePreviousAdaptiveArea(uv: vec2f, dimensions: vec2f, footprint: vec2f) -> vec4f {
  let countX = select(1u, u32(clamp(ceil(footprint.x * 2.0), 2.0, 8.0)), footprint.x > 1.05);
  let countY = select(1u, u32(clamp(ceil(footprint.y * 2.0), 2.0, 8.0)), footprint.y > 1.05);
  var accumulated = vec4f(0.0);
  for (var y: u32 = 0u; y < 8u; y += 1u) {
    if (y >= countY) { continue; }
    let offsetY = ((f32(y) + 0.5) / f32(countY) - 0.5) * footprint.y;
    for (var x: u32 = 0u; x < 8u; x += 1u) {
      if (x >= countX) { continue; }
      let offsetX = ((f32(x) + 0.5) / f32(countX) - 0.5) * footprint.x;
      accumulated += textureSampleLevel(
        previousTexture,
        sourceSampler,
        uv + vec2f(offsetX, offsetY) / dimensions,
        0.0,
      );
    }
  }
  return accumulated / f32(countX * countY);
}

fn luma(color: vec3f) -> f32 {
  return dot(color, vec3f(0.299, 0.587, 0.114));
}

fn motionError(uv: vec2f, offset: vec2f, texel: vec2f) -> f32 {
  var error = 0.0;
  let taps = array(vec2f(0.0), vec2f(2.0, 0.0), vec2f(-2.0, 0.0), vec2f(0.0, 2.0), vec2f(0.0, -2.0));
  for (var index: u32 = 0u; index < 5u; index += 1u) {
    let previous = textureSampleLevel(previousTexture, sourceSampler, uv + taps[index] * texel, 0.0).rgb;
    let current = textureSampleLevel(currentTexture, sourceSampler, uv + (taps[index] + offset) * texel, 0.0).rgb;
    error += abs(luma(previous) - luma(current));
  }
  return error / 5.0;
}

fn sampleMotionIntermediate(uv: vec2f, factor: f32, dimensions: vec2f) -> vec4f {
  let texel = 1.0 / dimensions;
  var bestOffset = vec2f(0.0);
  var bestError = 1000.0;
  // Separable search: resolve the horizontal component first, then refine the
  // vertical one around that winner. Five error evaluations instead of nine
  // still cover pure horizontal/vertical offsets plus the dominant diagonal;
  // an off-axis diagonal only degrades to the low-confidence blend.
  for (var x: i32 = -2; x <= 2; x += 2) {
    let candidate = vec2f(f32(x), 0.0);
    let error = motionError(uv, candidate, texel);
    if (error < bestError) {
      bestError = error;
      bestOffset = candidate;
    }
  }
  for (var y: i32 = -2; y <= 2; y += 4) {
    let candidate = vec2f(bestOffset.x, f32(y));
    let error = motionError(uv, candidate, texel);
    if (error < bestError) {
      bestError = error;
      bestOffset = candidate;
    }
  }
  let motion = bestOffset * texel;
  let previous = textureSampleLevel(previousTexture, sourceSampler, uv - motion * factor, 0.0);
  let current = textureSampleLevel(currentTexture, sourceSampler, uv + motion * (1.0 - factor), 0.0);
  let confidence = 1.0 - smoothstep(0.035, 0.16, bestError);
  return mix(current, mix(previous, current, factor), confidence);
}

@fragment
fn fragmentMain(@location(0) uv: vec2f) -> @location(0) vec4f {
  let dimensions = vec2f(textureDimensions(currentTexture));
  let factor = clamp(interpolationFactor.x, 0.0, 1.0);
  let rawSourcePixelsPerOutput = dimensions * vec2f(abs(dpdx(uv).x), abs(dpdy(uv).y));
  if ((factor <= 0.001 || factor >= 0.999)
      && all(abs(rawSourcePixelsPerOutput - vec2f(1.0)) < vec2f(0.001))) {
    if (factor < 0.5) {
      return textureSampleLevel(previousTexture, sourceSampler, uv, 0.0);
    }
    return textureSampleLevel(currentTexture, sourceSampler, uv, 0.0);
  }
  let sourcePixelsPerOutput = max(
    vec2f(1.0),
    rawSourcePixelsPerOutput,
  );
  if (factor > 0.001 && factor < 0.999) {
    return sampleMotionIntermediate(uv, factor, dimensions);
  }
  if (max(sourcePixelsPerOutput.x, sourcePixelsPerOutput.y) > 1.05) {
    if (factor < 0.5) {
      return samplePreviousAdaptiveArea(uv, dimensions, sourcePixelsPerOutput);
    }
    return sampleCurrentAdaptiveArea(uv, dimensions, sourcePixelsPerOutput);
  }
  if (factor < 0.5) {
    return textureSampleLevel(previousTexture, sourceSampler, uv, 0.0);
  }
  return sampleCurrentCatmullRom(uv, dimensions);
}
`;

export class Presentation {
  private pipeline: GPURenderPipeline | null = null;
  private bindGroupLayout: GPUBindGroupLayout | null = null;
  private bindGroup: GPUBindGroup | null = null;
  private sampler: GPUSampler | null = null;
  private uniform: GPUBuffer | null = null;
  private finalTexture: GPUTexture | null = null;
  private historyTextures: [GPUTexture, GPUTexture] | null = null;
  private historyBindGroups: [GPUBindGroup, GPUBindGroup] | null = null;
  private historyIndex = 0;

  constructor(
    private readonly device: GPUDevice,
    private readonly context: GPUCanvasContext,
    private readonly format: GPUTextureFormat,
  ) {}

  async initialize(): Promise<void> {
    this.bindGroupLayout = this.device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: {} },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: {} },
        { binding: 3, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      ],
    });
    this.pipeline = await this.device.createRenderPipelineAsync({
      layout: this.device.createPipelineLayout({ bindGroupLayouts: [this.bindGroupLayout] }),
      vertex: {
        module: this.device.createShaderModule({ code: fullscreenQuadWGSL }),
        entryPoint: 'vertexMain',
      },
      fragment: {
        module: this.device.createShaderModule({ code: adaptivePresentationWGSL }),
        entryPoint: 'fragmentMain',
        targets: [{ format: this.format }],
      },
      primitive: { topology: 'triangle-list' },
    });
    this.sampler = this.device.createSampler({
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
      minFilter: 'linear',
      magFilter: 'linear',
    });
    this.uniform = this.device.createBuffer({
      label: 'Frame interpolation factor',
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.bindCurrent();
  }

  attach(finalTexture: GPUTexture): void {
    this.finalTexture = finalTexture;
    this.releaseHistory();
    this.bindCurrent();
  }

  ensureHistory(enabled: boolean): FrameGenerationHistory | null {
    if (!enabled || !this.finalTexture) return null;
    this.releaseHistory();
    const descriptor: GPUTextureDescriptor = {
      label: 'Frame generation history',
      size: [this.finalTexture.width, this.finalTexture.height, 1],
      format: this.finalTexture.format,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    };
    const first = this.device.createTexture(descriptor);
    const second = this.device.createTexture(descriptor);
    this.historyTextures = [first, second];
    this.historyBindGroups = [
      this.createHistoryBindGroup(first, second),
      this.createHistoryBindGroup(second, first),
    ];
    this.historyIndex = 0;
    this.bindCurrent();
    const thisRef = this;
    return {
      seed: encoder => {
        thisRef.copyFinalTextureTo(encoder, first);
        thisRef.copyFinalTextureTo(encoder, second);
      },
      capture: encoder => {
        const textures = thisRef.historyTextures;
        if (!textures) return;
        thisRef.copyFinalTextureTo(encoder, thisRef.historyIndex === 0 ? textures[1] : textures[0]);
      },
      swap: () => {
        thisRef.historyIndex = thisRef.historyIndex === 0 ? 1 : 0;
        thisRef.bindCurrent();
      },
    };
  }

  releaseHistory(): void {
    for (const texture of this.historyTextures ?? []) {
      try {
        texture.destroy();
      } catch { void 0; }
    }
    this.historyTextures = null;
    this.historyBindGroups = null;
    this.historyIndex = 0;
  }

  private createHistoryBindGroup(previous: GPUTexture, current: GPUTexture): GPUBindGroup {
    return this.device.createBindGroup({
      layout: this.bindGroupLayout as GPUBindGroupLayout,
      entries: [
        { binding: 0, resource: this.sampler as GPUSampler },
        { binding: 1, resource: previous.createView() },
        { binding: 2, resource: current.createView() },
        { binding: 3, resource: { buffer: this.uniform as GPUBuffer } },
      ],
    });
  }

  private copyFinalTextureTo(encoder: GPUCommandEncoder, target: GPUTexture): void {
    const source = this.finalTexture as GPUTexture;
    encoder.copyTextureToTexture(
      { texture: source },
      { texture: target },
      [source.width, source.height, 1],
    );
  }

  bindCurrent(): void {
    const history = this.historyBindGroups?.[this.historyIndex] ?? null;
    if (history) {
      this.bindGroup = history;
      return;
    }
    if (!this.finalTexture || !this.bindGroupLayout || !this.sampler || !this.uniform) {
      this.bindGroup = null;
      return;
    }
    this.bindGroup = this.device.createBindGroup({
      layout: this.bindGroupLayout,
      entries: [
        { binding: 0, resource: this.sampler },
        { binding: 1, resource: this.finalTexture.createView() },
        { binding: 2, resource: this.finalTexture.createView() },
        { binding: 3, resource: { buffer: this.uniform } },
      ],
    });
  }

  writeFactor(factor: Float32Array<ArrayBuffer>): void {
    if (!this.uniform) return;
    this.device.queue.writeBuffer(this.uniform, 0, factor);
  }

  encode(encoder: GPUCommandEncoder): void {
    if (!this.pipeline || !this.bindGroup) return;
    const renderPass = encoder.beginRenderPass({
      colorAttachments: [{
        view: this.context.getCurrentTexture().createView(),
        clearValue: { r: 0, g: 0, b: 0, a: 1 },
        loadOp: 'clear',
        storeOp: 'store',
      }],
    });
    renderPass.setPipeline(this.pipeline);
    renderPass.setBindGroup(0, this.bindGroup);
    renderPass.draw(6);
    renderPass.end();
  }

  present(factor: Float32Array<ArrayBuffer>, label: string): void {
    this.writeFactor(factor);
    const encoder = this.device.createCommandEncoder({ label });
    this.encode(encoder);
    this.device.queue.submit([encoder.finish()]);
  }

  destroy(): void {
    this.releaseHistory();
    try {
      this.uniform?.destroy();
    } catch { void 0; }
    this.uniform = null;
    this.bindGroup = null;
  }
}
