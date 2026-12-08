export const PRESENT_CURRENT_FRAME: Float32Array<ArrayBuffer> = new Float32Array([1, 0, 0, 0]);
export const PRESENT_PREVIOUS_FRAME: Float32Array<ArrayBuffer> = new Float32Array([0, 0, 0, 0]);
export const PRESENT_INTERMEDIATE_FRAME: Float32Array<ArrayBuffer> = new Float32Array([0.5, 0, 0, 0]);

export const fullscreenQuadWGSL = `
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

export const adaptivePresentationWGSL = `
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
  for (var y: u32 = 0u; y < countY; y += 1u) {
    let offsetY = ((f32(y) + 0.5) / f32(countY) - 0.5) * footprint.y;
    for (var x: u32 = 0u; x < countX; x += 1u) {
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
  for (var y: u32 = 0u; y < countY; y += 1u) {
    let offsetY = ((f32(y) + 0.5) / f32(countY) - 0.5) * footprint.y;
    for (var x: u32 = 0u; x < countX; x += 1u) {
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