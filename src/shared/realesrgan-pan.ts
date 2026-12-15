import { WGSL_SR_LAYERS } from './generated-wgsl-sr';
import type { ContentRect } from './realesrgan-letterbox';

export interface PanUpdate {
  dx: number;
  dy: number;
  reuse: ContentRect;
}

export function planPan(crop: ContentRect, dx: number, dy: number): PanUpdate | null {
  if ((dx === 0) === (dy === 0)) return null;
  const horizontal = dx !== 0;
  const shift = horizontal ? dx : dy;
  const length = horizontal ? crop.width : crop.height;
  const radius = WGSL_SR_LAYERS.length;
  const start = Math.max(0, -shift);
  const end = length - Math.max(0, shift);
  if (end - start < 4 * radius) return null;
  const span = end - start - radius * 2;
  const reuse = horizontal
    ? { ...crop, x: crop.x + start + radius, width: span }
    : { ...crop, y: crop.y + start + radius, height: span };
  return { dx, dy, reuse };
}
