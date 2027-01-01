import { describe, expect, it } from 'vitest';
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
