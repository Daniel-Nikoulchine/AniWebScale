import { GENERATED_KERNELS } from '../src/shared/generated-kernels';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  anime4kDeviceHasShaderF16,
  clampTextureLoadCoordinates,
  convGroupBase,
  createAnime4KShaderDevice,
  foldShaderIntoOrigin,
  fuseConvShaders,
  optimizeConvShader,
  preserveAnime4KIntermediateRange,
  stripOutOfBoundsGuard,
} from '../src/shared/wgsl-rewrite';

describe('WGSL texture-load fidelity patch', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('clamps signed and unsigned two-dimensional coordinates', () => {
    const source = `
fn first(tex: texture_2d<f32>, pos: vec2u) -> vec4f {
  return textureLoad(tex, vec2i(i32(pos.x) - 1, i32(pos.y) + 1), 0);
}
fn second(tex: texture_2d<f32>, pos: vec2u) -> vec4f {
  return textureLoad(tex, pos - vec2u(1, 2), 0u);
}`;

    const patched = clampTextureLoadCoordinates(source);

    expect(patched).toContain(
      'textureLoad(tex, clamp(vec2i(vec2i(i32(pos.x) - 1, i32(pos.y) + 1)), vec2i(0), vec2i(textureDimensions(tex)) - vec2i(1)), 0)',
    );
    expect(patched).toContain(
      'textureLoad(tex, clamp(vec2i(pos - vec2u(1, 2)), vec2i(0), vec2i(textureDimensions(tex)) - vec2i(1)), 0u)',
    );
  });

  it('handles balanced comments and nested calls', () => {
    const source = `
fn sample(inputTexture: texture_2d<f32>, enabled: bool) -> vec4f {
  return textureLoad(
    inputTexture /* comma, ) and /* nested */ text */,
    select(vec2i(-1), helper(vec2i(1, 2)), enabled), // comma, )
    0i
  );
}`;

    const patched = clampTextureLoadCoordinates(source);

    expect(patched).toContain('vec2i(select(vec2i(-1), helper(vec2i(1, 2)), enabled))');
    expect(patched).toContain('textureDimensions(inputTexture /* comma, ) and /* nested */ text */)');
  });

  it('does not change storage, array or nonzero-mip loads', () => {
    const source = `
@group(0) @binding(0) var storageTexture: texture_storage_2d<rgba16float, read>;
@group(0) @binding(1) var arrayTexture: texture_2d_array<f32>;
@group(0) @binding(2) var sampledTexture: texture_2d<f32>;
let storageValue = textureLoad(storageTexture, position);
let arrayValue = textureLoad(arrayTexture, position, layer, 0);
let mipValue = textureLoad(sampledTexture, position, 1);
`;

    expect(clampTextureLoadCoordinates(source)).toBe(source);
  });

  it('does not rewrite other three-argument textureLoad overloads', () => {
    const source = `
fn oneDimensional(tex: texture_1d<f32>, pos: u32) -> vec4f {
  return textureLoad(tex, pos, 0);
}
fn threeDimensional(tex: texture_3d<f32>, pos: vec3u) -> vec4f {
  return textureLoad(tex, pos, 0u);
}
fn multisampled(tex: texture_multisampled_2d<f32>, pos: vec2u) -> vec4f {
  return textureLoad(tex, pos, 0);
}
fn depth(tex: texture_depth_2d, pos: vec2u) -> f32 {
  return textureLoad(tex, pos, 0);
}`;

    expect(clampTextureLoadCoordinates(source)).toBe(source);
  });

  it('ignores texture declarations inside comments', () => {
    const source = `
/* fn fake(tex: texture_2d<f32>) -> vec4f { */
fn loadUnresolved(pos: vec2u) -> vec4f {
  return textureLoad(tex, pos, 0);
}
`;

    expect(clampTextureLoadCoordinates(source)).toBe(source);
  });

  it('is idempotent', () => {
    const once = clampTextureLoadCoordinates(`
fn load(tex: texture_2d<f32>, pos: vec2u) -> vec4f {
  return textureLoad(tex, pos, 0);
}`);
    expect(clampTextureLoadCoordinates(once)).toBe(once);
  });

  it('patches shader modules while preserving GPUDevice receivers and descriptors', () => {
    vi.stubGlobal('GPUTextureUsage', { COPY_SRC: 1 });
    let shaderDescriptor: GPUShaderModuleDescriptor | undefined;
    let textureDescriptor: GPUTextureDescriptor | undefined;
    let textureReceiver: unknown;
    let trackedTexture: GPUTexture | undefined;
    const shaderModule = {} as GPUShaderModule;
    const texture = {} as GPUTexture;
    const device = {
      createShaderModule(descriptor: GPUShaderModuleDescriptor) {
        shaderDescriptor = descriptor;
        return shaderModule;
      },
      createTexture(descriptor: GPUTextureDescriptor) {
        textureDescriptor = descriptor;
        textureReceiver = this;
        return texture;
      },
    } as unknown as GPUDevice;
    const proxy = createAnime4KShaderDevice(device, textureCreated => {
      trackedTexture = textureCreated;
    });
    const original = {
      label: 'Anime4K test shader',
      code: `
fn load(tex: texture_2d<f32>, pos: vec2u) -> vec4f {
  return textureLoad(tex, pos - vec2u(1), 0);
}`,
    } satisfies GPUShaderModuleDescriptor;

    expect(proxy.createShaderModule(original)).toBe(shaderModule);
    expect(shaderDescriptor).not.toBe(original);
    expect(shaderDescriptor?.label).toBe(original.label);
    expect(shaderDescriptor?.code).toContain('anime4k-texture-load-clamp:v1');
    expect(original.code).not.toContain('anime4k-texture-load-clamp:v1');
    expect(proxy.createTexture({
      size: [1, 1],
      format: 'rgba8unorm',
      usage: 0x04,
    })).toBe(texture);
    expect(textureDescriptor?.usage).toBe(0x04 | 0x01);
    expect(textureReceiver).toBe(device);
    expect(trackedTexture).toBe(texture);
  });
});

describe('Anime4K intermediate-range fidelity patch', () => {
  const upstreamOverlay = `
@group(0) @binding(0) var mySampler: sampler;
@group(0) @binding(1) var tex_diff: texture_2d<f32>;
@group(0) @binding(2) var tex_origin: texture_2d<f32>;
@fragment
fn main(@location(0) fragUV: vec2<f32>) -> @location(0) vec4<f32> {
  let color_bilinear = textureSample(tex_origin, mySampler, fragUV);
  let color_addon = textureSample(tex_diff, mySampler, fragUV);
  return clamp(color_bilinear + color_addon,
    vec4<f32>(0., 0., 0., 0.), vec4<f32>(1., 1., 1., 1.));
}`;

  it('preserves over-range values in the exact upstream residual overlay', () => {
    const patched = preserveAnime4KIntermediateRange(upstreamOverlay);
    expect(patched).toContain('return color_bilinear + color_addon;');
    expect(patched).not.toContain('return clamp(color_bilinear + color_addon');
    expect(preserveAnime4KIntermediateRange(patched)).toBe(patched);
  });

  it('does not remove clamps from unrelated model shaders', () => {
    const modelShader = `
@group(0) @binding(0) var tex_diff: texture_2d<f32>;
fn main(value: vec4f) -> vec4f {
  return clamp(value, vec4f(0), vec4f(1));
}`;
    expect(preserveAnime4KIntermediateRange(modelShader)).toBe(modelShader);
  });
});

describe('WGSL out-of-bounds guard strip', () => {
  it('removes the standard guard when dim_out is only used there', () => {
    const source = `
@compute
@workgroup_size(8, 8)
fn computeMain(@builtin(global_invocation_id) pixel: vec3u) {
  let dim_out: vec2u = textureDimensions(tex_out);
  if (pixel.x >= dim_out.x || pixel.y >= dim_out.y) {
    return;
  }
  textureStore(tex_out, pixel.xy, vec4f(0.0));
}`;
    const stripped = stripOutOfBoundsGuard(source);
    expect(stripped).not.toContain('dim_out');
    expect(stripped).toContain('textureStore(tex_out, pixel.xy, vec4f(0.0));');
    expect(stripOutOfBoundsGuard(stripped)).toBe(stripped);
  });

  it('keeps the guard when dim_out is used elsewhere', () => {
    const source = `
fn computeMain(@builtin(global_invocation_id) pixel: vec3u) {
  let dim_out: vec2u = textureDimensions(tex_out);
  if (pixel.x >= dim_out.x || pixel.y >= dim_out.y) {
    return;
  }
  let scale: vec2f = vec2f(dim_out);
}`;
    expect(stripOutOfBoundsGuard(source)).toBe(source);
  });
});

function convKernel(outputName: string, matrix: string, bias: string): string {
  return `
@group(0) @binding(0) var in0: texture_2d<f32>;
@group(0) @binding(1) var in1: texture_2d<f32>;
@group(0) @binding(2) var in2: texture_2d<f32>;
@group(0) @binding(3) var ${outputName}: texture_storage_2d<rgba16float, write>;
fn max4(vector: vec4f, value: f32) -> vec4f {
  return max(vector, vec4f(value));
}

fn go_0(pos: vec2u, x_off: i32, y_off: i32) -> vec4f {
  return max4(textureLoad(in0, vec2i(i32(pos.x) + x_off, i32(pos.y) + y_off), 0), 0.0);
}

fn go_1(pos: vec2u, x_off: i32, y_off: i32) -> vec4f {
  return max4(-textureLoad(in2, vec2i(i32(pos.x) + x_off, i32(pos.y) + y_off), 0), 0.0);
}

@compute
@workgroup_size(8, 8)
fn computeMain(@builtin(global_invocation_id) pixel: vec3u) {
  let dim_out: vec2u = textureDimensions(${outputName});
  if (pixel.x >= dim_out.x || pixel.y >= dim_out.y) {
    return;
  }

  var result: vec4f = vec4f(0.0);
  result += mat4x4<f32>(${matrix}) * go_0(pixel.xy, -1, -1);
  result += mat4x4<f32>(${matrix}) * go_1(pixel.xy, 0, 1);
  result += vec4f(${bias});
  textureStore(${outputName}, pixel.xy, result);
}
`;
}

describe('Anime4K horizontal Winograd', () => {
  const { conv2d1tf, conv2d1tf1, conv2d1tf2 } = GENERATED_KERNELS.CNNSoftUL;
  const group = [conv2d1tf, conv2d1tf1, conv2d1tf2];
  const options = { halfMat: true, architecture: 'rdna-2' };

  it('covers an 8 by 8 output block with pairs of horizontal pixels', () => {
    const code = fuseConvShaders(group, options)!;
    expect(code).toContain('@workgroup_size(4, 8)');
    expect(code.match(/textureStore\(/g)).toHaveLength(6);
    expect(code.match(/textureLoad\(/g)).toHaveLength(36);
    expect(code.match(/mat4x4h\(/g)).toHaveLength(216);
    expect(clampTextureLoadCoordinates(code).match(/textureLoad\(\w+, clamp\(/g)).toHaveLength(36);
  });

  it('keeps the original path for other adapters, full precision and depth expansion', () => {
    expect(fuseConvShaders(group, { ...options, architecture: 'rdna-3' }))
      .toBe(fuseConvShaders(group, { halfMat: true }));
    expect(fuseConvShaders(group, { ...options, halfMat: false })).toBe(fuseConvShaders(group));
    expect(fuseConvShaders(group, { ...options, expandDepth: true }))
      .toBe(fuseConvShaders(group, { halfMat: true, expandDepth: true }));
  });

  it('falls back when one input lacks a complete 3 by 3 neighborhood', () => {
    const incomplete = [conv2d1tf.replace('pixel.xy, -1, -1', 'pixel.xy, 0, 0'), conv2d1tf1, conv2d1tf2];
    expect(fuseConvShaders(incomplete, options)).toBe(fuseConvShaders(incomplete, { halfMat: true }));
  });
});

describe('conv shader fusion', () => {
  const first = convKernel('out_a', '0.5, 0.25, 0.125, 0.0625, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12', '0.5, -0.5, 0.25, -0.25');
  const second = convKernel('out_b', '1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1', '0.125, 0.25, 0.5, 1');

  it('emits one dispatch with one shared load per tap', () => {
    const code = fuseConvShaders([first, second]) as string;

    expect(code).toContain('fn computeMain');
    expect(code.match(/fn computeMain/g)).toHaveLength(1);
    expect(code.match(/let v0: vec4f = textureLoad\(in0, vec2i\(i32\(pixel\.x\) \+ \(-1\), i32\(pixel\.y\) \+ \(-1\)\), 0\);/g)).toHaveLength(1);
    expect(code).toContain('@group(0) @binding(3) var out_0: texture_storage_2d<rgba16float, write>;');
    expect(code).toContain('@group(0) @binding(4) var out_1: texture_storage_2d<rgba16float, write>;');
    expect(code).toContain('r0 += vec4f(0.5, -0.5, 0.25, -0.25);');
    expect(code).toContain('r1 += vec4f(0.125, 0.25, 0.5, 1);');
    expect(code).toContain('textureStore(out_1, pixel.xy, r1);');
    expect(code).toContain('fn max4(vector: vec4f, value: f32) -> vec4f');
    expect(code).not.toContain('dim_out');
  });

  it('keeps the relative reach helper intact', () => {
    const code = fuseConvShaders([first, second]) as string;
    expect(code).toContain('max4(-v');
  });

  it('refuses to fuse a single shader', () => {
    expect(fuseConvShaders([first])).toBeNull();
  });

  it('expands three kernels into one depth-to-space output', () => {
    const third = convKernel('out_c', '1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1', '0, 0, 0, 0');
    const code = fuseConvShaders([first, second, third], { expandDepth: true }) as string;

    expect(code).toContain('@group(0) @binding(3) var depthSampler: sampler;');
    expect(code).toContain('@group(0) @binding(4) var tex_origin_depth: texture_2d<f32>;');
    expect(code).toContain('@group(0) @binding(5) var tex_out_depth: texture_storage_2d<rgba16float, write>;');
    expect(code).not.toContain('var out_0:');
    expect(code.match(/textureStore\(tex_out_depth,/g)).toHaveLength(4);
    expect(code).toContain('vec4f(r0.x, r1.x, r2.x, r2.x)');
    expect(code).toContain('vec4f(r0.y, r1.y, r2.y, r2.y)');
    expect(code).toContain('vec4f(r0.z, r1.z, r2.z, r2.z)');
    expect(code).toContain('vec4f(r0.w, r1.w, r2.w, r2.w)');
    expect(code).toContain('textureSampleLevel(tex_origin_depth, depthSampler,');
  });

  it('refuses depth expansion for fewer than three kernels', () => {
    expect(fuseConvShaders([first, second], { expandDepth: true })).toBeNull();
  });

  it('refuses to fuse shaders with different sampled inputs', () => {
    const other = second.replace('var in2: texture_2d<f32>;', 'var extra: texture_2d<f32>;');
    expect(fuseConvShaders([first, other])).toBeNull();
  });

  it('refuses to fuse shaders that are not plain conv kernels', () => {
    expect(fuseConvShaders([first, 'fn computeMain() {}'])).toBeNull();
  });

  it('accumulates in f16 when halfMat is set', () => {
    const code = fuseConvShaders([first, second], { halfMat: true }) as string;

    expect(code.startsWith('enable f16;')).toBe(true);
    expect(code).toContain('var r0: vec4<f16> = vec4<f16>(0.0);');
    expect(code).toContain('let v0: vec4<f16> = vec4<f16>(textureLoad(in0,');
    expect(code).toContain('mat4x4<f16>(');
    expect(code).not.toContain('mat4x4<f32>');
    expect(code).toContain('r0 += vec4<f16>(0.5, -0.5, 0.25, -0.25);');
    expect(code).toContain('textureStore(out_0, pixel.xy, vec4<f32>(r0));');
    expect(code).toContain('textureStore(out_1, pixel.xy, vec4<f32>(r1));');
    expect(code).toContain('fn max4(vector: vec4<f16>, value: f16) -> vec4<f16>');
  });

  it('stays in f32 by default', () => {
    const code = fuseConvShaders([first, second]) as string;
    expect(code).not.toContain('f16');
    const optimized = optimizeConvShader(first, { halfMat: true }) as string;
    expect(optimized.startsWith('enable f16;')).toBe(true);
    expect(optimized).toContain('textureStore(out_0, pixel.xy, vec4<f32>(r0));');
  });

  it('converts f16 components back to f32 for depth expansion', () => {
    const third = convKernel('out_c', '1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1', '0, 0, 0, 0');
    const code = fuseConvShaders([first, second, third], { expandDepth: true, halfMat: true }) as string;
    expect(code).toContain('vec4f(f32(r0.x), f32(r1.x), f32(r2.x), f32(r2.x))');
  });

  it('detects the shader-f16 device feature', () => {
    const withF16 = { features: new Set(['shader-f16']) } as unknown as GPUDevice;
    const without = { features: new Set<string>() } as unknown as GPUDevice;
    const bare = {} as GPUDevice;
    expect(anime4kDeviceHasShaderF16(withF16)).toBe(true);
    expect(anime4kDeviceHasShaderF16(without)).toBe(false);
    expect(anime4kDeviceHasShaderF16(bare)).toBe(false);
  });
});

describe('conv group folding', () => {
  const shader = `
@group(0) @binding(0) var tex: texture_2d<f32>;
@group(0) @binding(3) var depth_out: texture_storage_2d<rgba16float, write>;
fn computeMain(@builtin(global_invocation_id) pixel: vec3u) {
  var result: vec4f = textureLoad(tex, vec2i(pixel.xy), 0);
  textureStore(depth_out, pixel.xy, result);
}`;

  it('moves the origin into the compute pass', () => {
    const folded = foldShaderIntoOrigin(shader) as string;
    expect(folded).toContain('@group(0) @binding(3) var tex_origin_fold: texture_2d<f32>;');
    expect(folded).toContain('@group(0) @binding(4) var depth_out: texture_storage_2d<rgba16float, write>;');
    expect(folded).toContain('textureStore(depth_out, pixel.xy, result + textureLoad(tex_origin_fold, vec2i(pixel.xy), 0));');
  });

  it('folds a store that casts an f16 accumulator to f32', () => {
    const halfShader = shader.replace(
      'textureStore(depth_out, pixel.xy, result);',
      'textureStore(depth_out, pixel.xy, vec4<f32>(result));',
    );
    const folded = foldShaderIntoOrigin(halfShader) as string;
    expect(folded).toContain('textureStore(depth_out, pixel.xy, vec4<f32>(result) + textureLoad(tex_origin_fold, vec2i(pixel.xy), 0));');
  });

  it('returns null when there is nothing to fold', () => {
    expect(foldShaderIntoOrigin('fn computeMain() {}')).toBeNull();
  });

  it('reads the group index from the kernel name', () => {
    expect(convGroupBase('// Name: conv2d1tf1\nfn go_0() {}')).toEqual({ base: 'conv2d1tf', index: 1 });
    expect(convGroupBase('// Name: conv2dtf\nfn go_0() {}')).toEqual({ base: 'conv2dtf', index: 0 });
    expect(convGroupBase('// Name: conv2dlasttf2\nfn go_0() {}')).toEqual({ base: 'conv2dlasttf', index: 2 });
    expect(convGroupBase('fn go_0() {}')).toBeNull();
  });
});
