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
@group(0) @binding(1) var currentTexture: texture_2d<f32>;

@fragment
fn halfSizeMain(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let center = position.xy * 2.0;
  let scale = 1.0 / vec2f(textureDimensions(currentTexture));
  let low = (center - vec2f(0.625)) * scale;
  let high = (center + vec2f(0.625)) * scale;
  return 0.25 * (
    textureSampleLevel(currentTexture, sourceSampler, low, 0.0)
    + textureSampleLevel(currentTexture, sourceSampler, vec2f(high.x, low.y), 0.0)
    + textureSampleLevel(currentTexture, sourceSampler, vec2f(low.x, high.y), 0.0)
    + textureSampleLevel(currentTexture, sourceSampler, high, 0.0)
  );
}

fn sampleCurrentCatmullRom(uv: vec2f, dimensions: vec2f) -> vec4f {
  let texel = uv * dimensions - vec2f(0.5);
  let base = floor(texel);
  let t = texel - base;
  let inverse = vec2f(1.0) - t;
  let left = -0.5 * t * inverse * inverse;
  let right = -0.5 * inverse * t * t;
  let middle = vec2f(1.0) - left - right;
  let innerRight = t * (vec2f(0.5) + t * (vec2f(2.0) - 1.5 * t));
  let low = (base - vec2f(0.5)) / dimensions;
  let mid = (base + vec2f(0.5) + innerRight / middle) / dimensions;
  let high = (base + vec2f(2.5)) / dimensions;
  return
    left.y * (
      left.x * textureSampleLevel(currentTexture, sourceSampler, vec2f(low.x, low.y), 0.0)
      + middle.x * textureSampleLevel(currentTexture, sourceSampler, vec2f(mid.x, low.y), 0.0)
      + right.x * textureSampleLevel(currentTexture, sourceSampler, vec2f(high.x, low.y), 0.0)
    ) +
    middle.y * (
      left.x * textureSampleLevel(currentTexture, sourceSampler, vec2f(low.x, mid.y), 0.0)
      + middle.x * textureSampleLevel(currentTexture, sourceSampler, vec2f(mid.x, mid.y), 0.0)
      + right.x * textureSampleLevel(currentTexture, sourceSampler, vec2f(high.x, mid.y), 0.0)
    ) +
    right.y * (
      left.x * textureSampleLevel(currentTexture, sourceSampler, vec2f(low.x, high.y), 0.0)
      + middle.x * textureSampleLevel(currentTexture, sourceSampler, vec2f(mid.x, high.y), 0.0)
      + right.x * textureSampleLevel(currentTexture, sourceSampler, vec2f(high.x, high.y), 0.0)
    );
}

fn sampleCurrentAdaptiveArea(uv: vec2f, dimensions: vec2f, footprint: vec2f) -> vec4f {
  let countX = select(1u, u32(clamp(ceil(footprint.x * 2.0), 2.0, 4.0)), footprint.x > 1.05);
  let countY = select(1u, u32(clamp(ceil(footprint.y * 2.0), 2.0, 4.0)), footprint.y > 1.05);
  if (countX == 3u && countY == 3u) {
    return sampleAreaGrid(uv, dimensions, footprint, 3u, 3u);
  }
  if (countX == 4u && countY == 4u) {
    return sampleAreaGrid(uv, dimensions, footprint, 4u, 4u);
  }
  return sampleAreaGrid(uv, dimensions, footprint, countX, countY);
}

fn sampleAreaGrid(uv: vec2f, dimensions: vec2f, footprint: vec2f, countX: u32, countY: u32) -> vec4f {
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

@fragment
fn fragmentMain(@location(0) uv: vec2f) -> @location(0) vec4f {
  let dimensions = vec2f(textureDimensions(currentTexture));
  let rawSourcePixelsPerOutput = dimensions * vec2f(abs(dpdx(uv).x), abs(dpdy(uv).y));
  if (all(abs(rawSourcePixelsPerOutput - vec2f(1.0)) < vec2f(0.001))) {
    return textureSampleLevel(currentTexture, sourceSampler, uv, 0.0);
  }
  let sourcePixelsPerOutput = max(
    vec2f(1.0),
    rawSourcePixelsPerOutput,
  );
  if (max(sourcePixelsPerOutput.x, sourcePixelsPerOutput.y) > 1.05) {
    return sampleCurrentAdaptiveArea(uv, dimensions, sourcePixelsPerOutput);
  }
  return sampleCurrentCatmullRom(uv, dimensions);
}
`;