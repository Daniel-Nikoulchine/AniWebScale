import { describe, expect, it } from 'vitest';
import {
  adaptiveRealEsrganTiling,
  planRealEsrganTiles,
} from '../src/shared/realesrgan-tile-geometry.js';
import {
  detectContentRectRgba,
  fullContentRect,
  verifyCropHoldsRgba,
  LETTERBOX_BYTE_THRESHOLD,
} from '../src/shared/realesrgan-letterbox';
import { hashFrameBytes } from '../src/shared/realesrgan-stillframe';

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state |= 0;
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('tile plan coverage fuzz', () => {
  it('covers every pixel with in-bounds uniform tiles', () => {
    const rand = mulberry32(0xC0FFEE);
    for (let iter = 0; iter < 60; iter += 1) {
      const width = 1 + Math.floor(rand() * 160);
      const height = 1 + Math.floor(rand() * 160);
      const geometry = adaptiveRealEsrganTiling(width, height, {});
      const plan = planRealEsrganTiles(width, height, geometry);
      let failure: string | null = null;
      const fail = (message: string) => {
        if (failure === null) failure = `${width}x${height}: ${message}`;
      };
      if (plan.tiles.length === 0) fail('no tiles');
      const first = plan.tiles[0];
      const covered = new Uint8Array(width * height);
      if (first) {
        for (const tile of plan.tiles) {
          if (tile.width !== first.width) fail(`tile width ${tile.width} differs from first ${first.width}`);
          if (tile.height !== first.height) fail(`tile height ${tile.height} differs from first ${first.height}`);
          if (tile.width <= 0) fail(`tile width ${tile.width} is not positive`);
          if (tile.height <= 0) fail(`tile height ${tile.height} is not positive`);
          if (tile.x < 0) fail(`tile x ${tile.x} is negative`);
          if (tile.y < 0) fail(`tile y ${tile.y} is negative`);
          if (tile.x + tile.width > width) fail(`tile right edge ${tile.x + tile.width} exceeds width ${width}`);
          if (tile.y + tile.height > height) fail(`tile bottom edge ${tile.y + tile.height} exceeds height ${height}`);
          for (let y = tile.y; y < tile.y + tile.height; y += 1) {
            for (let x = tile.x; x < tile.x + tile.width; x += 1) {
              covered[y * width + x] = 1;
            }
          }
        }
        for (let i = 0; i < covered.length; i += 1) {
          if (covered[i] !== 1) {
            fail(`pixel ${i} is uncovered`);
            break;
          }
        }
      }
      expect(failure).toBeNull();
    }
  });

  it('keeps large frames tiled and bounded', () => {
    const rand = mulberry32(0xB16B00B5);
    for (let iter = 0; iter < 50; iter += 1) {
      const width = 601 + Math.floor(rand() * 3495);
      const height = 601 + Math.floor(rand() * 3495);
      const geometry = adaptiveRealEsrganTiling(width, height, {});
      const plan = planRealEsrganTiles(width, height, geometry);
      for (const tile of plan.tiles) {
        expect(tile.width).toBeLessThanOrEqual(geometry.maxTileSize);
        expect(tile.height).toBeLessThanOrEqual(geometry.maxTileSize);
        expect(tile.x + tile.width).toBeLessThanOrEqual(width);
        expect(tile.y + tile.height).toBeLessThanOrEqual(height);
      }
    }
  });
});

describe('letterbox detect/verify fuzz', () => {
  it('detects exact bars and verifies on the same frame', () => {
    const rand = mulberry32(0xDECAFBAD);
    for (let iter = 0; iter < 60; iter += 1) {
      const width = 16 + Math.floor(rand() * 240);
      const height = 16 + Math.floor(rand() * 240);
      const top = Math.floor(rand() * (height / 4));
      const bottom = Math.floor(rand() * (height / 4));
      const left = Math.floor(rand() * (width / 4));
      const right = Math.floor(rand() * (width / 4));
      const data = new Uint8Array(width * height * 4);
      for (let i = 0; i < data.length; i += 1) {
        data[i] = LETTERBOX_BYTE_THRESHOLD + 1 + Math.floor(rand() * (255 - LETTERBOX_BYTE_THRESHOLD));
      }
      for (let i = 3; i < data.length; i += 4) data[i] = 255;
      for (let y = 0; y < top; y += 1) {
        for (let x = 0; x < width; x += 1) {
          const o = (y * width + x) * 4;
          data[o] = 0; data[o + 1] = 0; data[o + 2] = 0;
        }
      }
      for (let y = height - bottom; y < height; y += 1) {
        for (let x = 0; x < width; x += 1) {
          const o = (y * width + x) * 4;
          data[o] = 0; data[o + 1] = 0; data[o + 2] = 0;
        }
      }
      for (let y = top; y < height - bottom; y += 1) {
        for (let x = 0; x < left; x += 1) {
          const o = (y * width + x) * 4;
          data[o] = 0; data[o + 1] = 0; data[o + 2] = 0;
        }
        for (let x = width - right; x < width; x += 1) {
          const o = (y * width + x) * 4;
          data[o] = 0; data[o + 1] = 0; data[o + 2] = 0;
        }
      }
      const expected = (top + bottom >= height || left + right >= width)
        ? fullContentRect(width, height)
        : { x: left, y: top, width: width - left - right, height: height - top - bottom };
      const detected = detectContentRectRgba(data, width, height);
      expect(detected).toEqual(expected);
      expect(verifyCropHoldsRgba(data, width, height, detected)).toBe(true);
    }
  });

  it('keeps fully black frames whole', () => {
    const data = new Uint8Array(64 * 64 * 4);
    expect(detectContentRectRgba(data, 64, 64)).toEqual(fullContentRect(64, 64));
  });
});

describe('stillframe hash fuzz', () => {
  it('is deterministic and length-sensitive', () => {
    const rand = mulberry32(1234);
    for (let iter = 0; iter < 50; iter += 1) {
      const len = 64 + Math.floor(rand() * 4096);
      const bytes = new Uint8Array(len);
      for (let i = 0; i < len; i += 1) bytes[i] = Math.floor(rand() * 256);
      expect(hashFrameBytes(bytes)).toBe(hashFrameBytes(bytes.slice()));
      if (len > 64) {
        expect(hashFrameBytes(bytes)).not.toBe(hashFrameBytes(bytes.slice(0, len - 1)));
      }
    }
  });
});
