import { WGSL_SR_LAYERS } from './generated-wgsl-sr';
import type { ContentRect } from './realesrgan-letterbox';
import type { PanUpdate } from './realesrgan-pan';

export type TextureUpdate = ContentRect | PanUpdate | { pan: PanUpdate | null; regions: ContentRect[] };

export const MAX_REGIONS = 8;
const MAX_MARGIN = WGSL_SR_LAYERS.length * 2 - 1;
const AVERAGE_MARGIN = Math.floor((3 * WGSL_SR_LAYERS.length - 1) / 2);

export function intersectChange(rect: ContentRect, crop: ContentRect): ContentRect | null {
  const x = Math.max(crop.x, rect.x);
  const y = Math.max(crop.y, rect.y);
  const right = Math.min(crop.x + crop.width, rect.x + rect.width);
  const bottom = Math.min(crop.y + crop.height, rect.y + rect.height);
  return right > x && bottom > y ? { x, y, width: right - x, height: bottom - y } : null;
}

function cost(rect: ContentRect): number {
  return (rect.width + 2 * AVERAGE_MARGIN) * (rect.height + 2 * AVERAGE_MARGIN);
}

export function planRegions(
  crop: ContentRect,
  changed: ContentRect,
  cells: ContentRect[],
  pan: PanUpdate | null,
): TextureUpdate {
  const regions: ContentRect[] = [];
  const regionCosts: number[] = [];
  for (const cell of cells) {
    let area = intersectChange(cell, crop);
    if (!area) continue;
    let areaCost = cost(area);
    for (let i = regions.length - 1; i >= 0; --i) {
      const other = regions[i]!;
      const x = Math.min(area.x, other.x);
      const y = Math.min(area.y, other.y);
      const right = Math.max(area.x + area.width, other.x + other.width);
      const bottom = Math.max(area.y + area.height, other.y + other.height);
      const width = right - x;
      const height = bottom - y;
      const overlap = width < area.width + other.width + 2 * MAX_MARGIN
        && height < area.height + other.height + 2 * MAX_MARGIN;
      const joinedCost = (width + 2 * AVERAGE_MARGIN) * (height + 2 * AVERAGE_MARGIN);
      if (overlap || joinedCost <= areaCost + regionCosts[i]!) {
        regions.splice(i, 1);
        regionCosts.splice(i, 1);
        area = { x, y, width, height };
        areaCost = joinedCost;
        i = regions.length;
      }
    }
    regions.push(area);
    regionCosts.push(areaCost);
    if (regions.length > MAX_REGIONS) return changed;
  }
  if (!regions.length) return pan ?? changed;
  if (!pan && regions.length === 1) return changed;
  const border = pan ? (Math.abs(pan.dx || pan.dy) + 2 * AVERAGE_MARGIN) * (pan.dx ? crop.height : crop.width) : 0;
  let work = border;
  for (const areaCost of regionCosts) work += areaCost;
  return work < cost(changed) * 0.8 ? { pan, regions } : changed;
}
