import { describe, expect, it } from 'vitest';
import { fullContentRect, rectCovers } from '../src/shared/realesrgan-letterbox';
import { planPan } from '../src/shared/realesrgan-pan';
import { planRegions } from '../src/shared/realesrgan-regions';

const frame = fullContentRect(853, 480);
const point = (x: number, y: number) => ({ x, y, width: 1, height: 1 });

describe('RealESRGAN disjoint updates', () => {
  it('keeps the static center out of a four-corner redraw', () => {
    const corners = [point(0, 0), point(852, 0), point(0, 479), point(852, 479)];
    expect(planRegions(frame, frame, corners, null)).toEqual({ regions: corners, pan: null });
  });

  it('merges overlapping convolution margins, including a late bridge between changes', () => {
    const changes = [point(0, 0), point(120, 120), point(60, 60), point(852, 479)];
    expect(planRegions(frame, frame, changes, null)).toEqual({
      pan: null, regions: [fullContentRect(121, 121), point(852, 479)],
    });
  });

  it('clips repairs to the active crop and keeps the pan underneath them', () => {
    const crop = { x: 15, y: 22, width: 803, height: 410 };
    const pan = planPan(crop, 0, -4);
    const changes = [point(19, 1), { x: 14, y: 21, width: 10, height: 9 }, point(412, 204)];
    expect(planRegions(crop, crop, changes, pan)).toEqual({
      pan, regions: [{ x: 15, y: 22, width: 9, height: 8 }, point(412, 204)],
    });
  });

  it('recomputes the whole change when there are too many disconnected regions', () => {
    const changes = Array.from({ length: 9 }, (_, i) => point((i % 3) * 426, Math.floor(i / 3) * 239));
    expect(planRegions(frame, frame, changes, planPan(frame, 1, 0))).toEqual(frame);
  });

  it('covers all changed pixels without overlapping first-layer writes', () => {
    let seed = 21;
    const random = (limit: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed % limit;
    };
    for (let run = 0; run < 100; ++run) {
      const cells = Array.from({ length: 2 + random(10) }, () => point(random(frame.width), random(frame.height)));
      const plan = planRegions(frame, frame, cells, null);
      if (!('regions' in plan)) {
        expect(plan).toEqual(frame);
        continue;
      }
      for (const cell of cells) expect(plan.regions.some(area => rectCovers(area, cell))).toBe(true);
      for (const [i, a] of plan.regions.entries()) {
        for (const b of plan.regions.slice(i + 1)) {
          const dx = Math.max(a.x - b.x - b.width, b.x - a.x - a.width);
          const dy = Math.max(a.y - b.y - b.height, b.y - a.y - a.height);
          expect(Math.max(dx, dy)).toBeGreaterThanOrEqual(70);
        }
      }
    }
  });
});
