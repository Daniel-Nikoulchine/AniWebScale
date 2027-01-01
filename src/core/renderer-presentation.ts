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