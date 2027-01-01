import { describe, expect, it } from 'vitest';
import { minifyWGSL } from '../scripts/wgsl-minify.mjs';
import { convGroupBase } from '../src/shared/wgsl-rewrite';

describe('minifyWGSL', () => {
  it.each(['\n', '\r\n'])('keeps the kernel name that conv fusion groups by', newline => {
    const shader = ['// Layer: test', '// Name: conv2d1tf2', '  fn main() {} // note', '/* block */'].join(newline);
    const minified = minifyWGSL(shader);

    expect(convGroupBase(minified)).toEqual({ base: 'conv2d1tf', index: 2 });
    expect(minified).not.toMatch(/Layer|note|block/);
  });
});
