import { describe, expect, it } from 'vitest';
import {
  adaptiveRealEsrganTiling,
  defaultOverlapFor,
  featherWindowForOverlap,
  planRealEsrganTiles,
  planUniformTiles as planCanonicalTiles,
  planWorkerFrame,
} from '../src/shared/realesrgan-tile-geometry';

const GEOMETRIES: Array<[number, number]> = [
  [640, 360],
  [853, 480],
  [960, 540],
  [1280, 720],
  [1920, 1080],
  [640, 900],
  [3840, 2160],
];

describe('canonical geometry agreement', () => {
  for (const [w, h] of GEOMETRIES) {
    it(`uniform plan matches the adaptive plan at ${w}x${h}`, () => {
      const opts = adaptiveRealEsrganTiling(w, h);
      const content = planRealEsrganTiles(w, h, opts);
      const uniform = planCanonicalTiles(w, h, opts.maxTileSize, opts.overlap, opts.singleTileMaxHeight);
      expect(uniform).toEqual(content.tiles);
    });
  }

  it('worker frame geometry matches the adaptive policy', () => {
    for (const [w, h] of GEOMETRIES) {
      const frame = planWorkerFrame(w, h);
      const opts = adaptiveRealEsrganTiling(w, h);
      expect(frame.maxTileSize).toBe(opts.maxTileSize);
      expect(frame.overlap).toBe(opts.overlap);
      expect(frame.singleTileMaxHeight).toBe(opts.singleTileMaxHeight);
      expect(frame.tiles).toEqual(planRealEsrganTiles(w, h, opts).tiles);
      expect(frame.featherWindow).toBe(featherWindowForOverlap(opts.overlap));
    }
  });

  it('feather rule holds: overlap 24 always yields window 48', () => {
    expect(defaultOverlapFor(512)).toBe(24);
    expect(defaultOverlapFor(384)).toBe(24);
    expect(featherWindowForOverlap(24)).toBe(48);
  });

  it('canonical planner rejects invalid input like the content wrapper', () => {
    expect(() => planCanonicalTiles(0, 480, 512, 24, 576)).toThrow(/width/);
    expect(() => planCanonicalTiles(640, 480, 512, 512, 576)).toThrow(/overlap/);
    expect(() => planRealEsrganTiles(640, 480, {
      maxTileSize: 512, overlap: 24, singleTileMaxHeight: 0,
    })).toThrow(/singleTileMaxHeight/);
  });
});
