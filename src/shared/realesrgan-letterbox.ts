
import { packedRgbaView } from './realesrgan-pixels';

export interface ContentRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export const LETTERBOX_BYTE_THRESHOLD = 4;
const LETTERBOX_FLOAT_THRESHOLD = 4 / 255;
export const LETTERBOX_REDETECT_INTERVAL = 30;
const LETTERBOX_SHRINK_CONFIRMATIONS = 2;
const LETTERBOX_MIN_SAVED_FRAC = 0.01;
const LETTERBOX_MIN_CONTENT_DIM = 64;

export function fullContentRect(width: number, height: number): ContentRect {
  return { x: 0, y: 0, width, height };
}

export function isFullFrame(rect: ContentRect, width: number, height: number): boolean {
  return rect.x === 0 && rect.y === 0 && rect.width === width && rect.height === height;
}

export function rectEquals(a: ContentRect, b: ContentRect): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

export function rectCovers(outer: ContentRect, inner: ContentRect): boolean {
  return outer.x <= inner.x
    && outer.y <= inner.y
    && outer.x + outer.width >= inner.x + inner.width
    && outer.y + outer.height >= inner.y + inner.height;
}

export function savedFraction(rect: ContentRect, width: number, height: number): number {
  const total = width * height;
  if (total <= 0) return 0;
  return 1 - (rect.width * rect.height) / total;
}

export function contentRectKey(rect: ContentRect): string {
  return `${rect.x},${rect.y},${rect.width}x${rect.height}`;
}

function clampRect(rect: ContentRect, width: number, height: number): ContentRect {
  const x = Math.min(Math.max(0, rect.x), width);
  const y = Math.min(Math.max(0, rect.y), height);
  return {
    x,
    y,
    width: Math.min(Math.max(0, rect.width), width - x),
    height: Math.min(Math.max(0, rect.height), height - y),
  };
}

export function detectContentRectRgba(
  data: Uint8Array,
  width: number,
  height: number,
  threshold = LETTERBOX_BYTE_THRESHOLD,
): ContentRect {
  if (data.length < width * height * 4) {
    throw new Error(`detectContentRectRgba: need ${width * height * 4} bytes, got ${data.length}.`);
  }
  const words = threshold >= 0 && threshold < 127
    ? packedRgbaView(data, Math.floor(data.byteLength / 4))
    : null;
  const rowIsBlack = (y: number): boolean => {
    if (words) {
      const base = y * width;
      const addMask = (127 - threshold) * 0x010101;
      for (let p = base; p < base + width; p += 1) {
        if ((((words[p]! & 0x00ffffff) & 0x7f7f7f) + addMask) & 0x808080) return false;
      }
      return true;
    }
    const base = y * width * 4;
    for (let x = 0; x < width; x += 1) {
      const o = base + x * 4;
      if (data[o]! > threshold || data[o + 1]! > threshold || data[o + 2]! > threshold) return false;
    }
    return true;
  };
  let top = 0;
  while (top < height && rowIsBlack(top)) top += 1;
  if (top >= height) return fullContentRect(width, height);
  let bottom = height - 1;
  while (bottom > top && rowIsBlack(bottom)) bottom -= 1;
  const colIsBlack = (x: number): boolean => {
    for (let y = top; y <= bottom; y += 1) {
      const o = (y * width + x) * 4;
      if (data[o]! > threshold || data[o + 1]! > threshold || data[o + 2]! > threshold) return false;
    }
    return true;
  };
  let left = 0;
  while (left < width && colIsBlack(left)) left += 1;
  if (left >= width) return fullContentRect(width, height);
  let right = width - 1;
  while (right > left && colIsBlack(right)) right -= 1;
  return clampRect({ x: left, y: top, width: right - left + 1, height: bottom - top + 1 }, width, height);
}

export function detectContentRectPlanar(
  data: Float32Array,
  width: number,
  height: number,
  threshold = LETTERBOX_FLOAT_THRESHOLD,
): ContentRect {
  const pixels = width * height;
  if (data.length < 3 * pixels) {
    throw new Error(`detectContentRectPlanar: need ${3 * pixels} floats, got ${data.length}.`);
  }
  const rowIsBlack = (y: number): boolean => {
    const base = y * width;
    for (let x = 0; x < width; x += 1) {
      const p = base + x;
      if (data[p]! > threshold || data[p + pixels]! > threshold || data[p + 2 * pixels]! > threshold) {
        return false;
      }
    }
    return true;
  };
  let top = 0;
  while (top < height && rowIsBlack(top)) top += 1;
  if (top >= height) return fullContentRect(width, height);
  let bottom = height - 1;
  while (bottom > top && rowIsBlack(bottom)) bottom -= 1;
  const colIsBlack = (x: number): boolean => {
    for (let y = top; y <= bottom; y += 1) {
      const p = y * width + x;
      if (data[p]! > threshold || data[p + pixels]! > threshold || data[p + 2 * pixels]! > threshold) {
        return false;
      }
    }
    return true;
  };
  let left = 0;
  while (left < width && colIsBlack(left)) left += 1;
  if (left >= width) return fullContentRect(width, height);
  let right = width - 1;
  while (right > left && colIsBlack(right)) right -= 1;
  return clampRect({ x: left, y: top, width: right - left + 1, height: bottom - top + 1 }, width, height);
}

export function cropRgbaRect(
  src: Uint8Array,
  srcWidth: number,
  srcHeight: number,
  rect: ContentRect,
  out: Uint8Array,
): Uint8Array {
  if (out.length !== rect.width * rect.height * 4) {
    throw new Error(`cropRgbaRect: out must hold ${rect.width * rect.height * 4} bytes, got ${out.length}.`);
  }
  if (src.length < srcWidth * srcHeight * 4) {
    throw new Error(`cropRgbaRect: src must hold ${srcWidth * srcHeight * 4} bytes, got ${src.length}.`);
  }
  for (let row = 0; row < rect.height; row += 1) {
    const srcOffset = ((rect.y + row) * srcWidth + rect.x) * 4;
    out.set(src.subarray(srcOffset, srcOffset + rect.width * 4), row * rect.width * 4);
  }
  return out;
}

export function cropPlanarRect(
  src: Float32Array,
  srcWidth: number,
  srcHeight: number,
  rect: ContentRect,
  out: Float32Array,
): Float32Array {
  const srcPixels = srcWidth * srcHeight;
  const dstPixels = rect.width * rect.height;
  if (src.length < 3 * srcPixels) {
    throw new Error(`cropPlanarRect: src must hold ${3 * srcPixels} floats, got ${src.length}.`);
  }
  if (out.length !== 3 * dstPixels) {
    throw new Error(`cropPlanarRect: out must hold ${3 * dstPixels} floats, got ${out.length}.`);
  }
  for (let c = 0; c < 3; c += 1) {
    const srcPlane = src.subarray(c * srcPixels, (c + 1) * srcPixels);
    const dstPlane = out.subarray(c * dstPixels, (c + 1) * dstPixels);
    for (let row = 0; row < rect.height; row += 1) {
      const srcOffset = (rect.y + row) * srcWidth + rect.x;
      dstPlane.set(srcPlane.subarray(srcOffset, srcOffset + rect.width), row * rect.width);
    }
  }
  return out;
}

function gcd(a: number, b: number): number {
  let x = Math.abs(a);
  let y = Math.abs(b);
  while (y !== 0) {
    const rest = x % y;
    x = y;
    y = rest;
  }
  return x === 0 ? 1 : x;
}

export function snapCropToTargetGrid(
  rect: ContentRect,
  fullWidth: number,
  fullHeight: number,
  targetWidth: number,
  targetHeight: number,
): ContentRect {
  if (targetWidth <= 0 || targetHeight <= 0) return rect;
  const stepX = fullWidth / gcd(fullWidth, targetWidth);
  const stepY = fullHeight / gcd(fullHeight, targetHeight);
  if (stepX <= 1 && stepY <= 1) return rect;
  const MAX_SNAP_STEP = 4;
  const x0 = stepX <= MAX_SNAP_STEP ? Math.floor(rect.x / stepX) * stepX : rect.x;
  const x1 = stepX <= MAX_SNAP_STEP ? Math.ceil((rect.x + rect.width) / stepX) * stepX : rect.x + rect.width;
  const y0 = stepY <= MAX_SNAP_STEP ? Math.floor(rect.y / stepY) * stepY : rect.y;
  const y1 = stepY <= MAX_SNAP_STEP ? Math.ceil((rect.y + rect.height) / stepY) * stepY : rect.y + rect.height;
  return clampRect({ x: x0, y: y0, width: x1 - x0, height: y1 - y0 }, fullWidth, fullHeight);
}

export function verifyCropHoldsRgba(
  data: Uint8Array,
  width: number,
  height: number,
  crop: ContentRect,
  threshold = LETTERBOX_BYTE_THRESHOLD,
): boolean {
  const words = threshold >= 0 && threshold < 127
    ? packedRgbaView(data, Math.floor(data.byteLength / 4))
    : null;
  if (words) {
    const addMask = (127 - threshold) * 0x010101;
    const scanRow = (y: number, x0: number, x1: number): boolean => {
      const base = y * width;
      for (let p = base + x0; p < base + x1; p += 1) {
        if ((((words[p]! & 0x00ffffff) & 0x7f7f7f) + addMask) & 0x808080) return false;
      }
      return true;
    };
    for (let y = 0; y < crop.y; y += 1) {
      if (!scanRow(y, 0, width)) return false;
    }
    for (let y = crop.y + crop.height; y < height; y += 1) {
      if (!scanRow(y, 0, width)) return false;
    }
    for (let y = crop.y; y < crop.y + crop.height; y += 1) {
      if (!scanRow(y, 0, crop.x)) return false;
      if (!scanRow(y, crop.x + crop.width, width)) return false;
    }
    return true;
  }
  const pixelOver = (o: number): boolean =>
    data[o]! > threshold || data[o + 1]! > threshold || data[o + 2]! > threshold;
  for (let y = 0; y < crop.y; y += 1) {
    const base = y * width * 4;
    for (let x = 0; x < width; x += 1) {
      if (pixelOver(base + x * 4)) return false;
    }
  }
  for (let y = crop.y + crop.height; y < height; y += 1) {
    const base = y * width * 4;
    for (let x = 0; x < width; x += 1) {
      if (pixelOver(base + x * 4)) return false;
    }
  }
  for (let y = crop.y; y < crop.y + crop.height; y += 1) {
    const base = y * width * 4;
    for (let x = 0; x < crop.x; x += 1) {
      if (pixelOver(base + x * 4)) return false;
    }
    for (let x = crop.x + crop.width; x < width; x += 1) {
      if (pixelOver(base + x * 4)) return false;
    }
  }
  return true;
}

export function verifyCropHoldsPlanar(
  data: Float32Array,
  width: number,
  height: number,
  crop: ContentRect,
  threshold = LETTERBOX_FLOAT_THRESHOLD,
): boolean {
  const pixels = width * height;
  const scanRow = (y: number, x0: number, x1: number): boolean => {
    const base = y * width;
    for (let p = base + x0; p < base + x1; p += 1) {
      if (data[p]! > threshold || data[p + pixels]! > threshold || data[p + 2 * pixels]! > threshold) {
        return false;
      }
    }
    return true;
  };
  for (let y = 0; y < crop.y; y += 1) {
    if (!scanRow(y, 0, width)) return false;
  }
  for (let y = crop.y + crop.height; y < height; y += 1) {
    if (!scanRow(y, 0, width)) return false;
  }
  for (let y = crop.y; y < crop.y + crop.height; y += 1) {
    if (!scanRow(y, 0, crop.x)) return false;
    if (!scanRow(y, crop.x + crop.width, width)) return false;
  }
  return true;
}

export class LetterboxTracker {
  private framesSinceDetect = LETTERBOX_REDETECT_INTERVAL;
  private active: ContentRect | null = null;
  private pending: ContentRect | null = null;
  private pendingConfirmations = 0;

  get detectionDue(): boolean {
    return this.framesSinceDetect + 1 >= LETTERBOX_REDETECT_INTERVAL;
  }

  poll(): boolean {
    const due = this.detectionDue;
    this.framesSinceDetect = due ? 0 : this.framesSinceDetect + 1;
    return due;
  }

  current(fullWidth: number, fullHeight: number): ContentRect {
    return this.active ?? fullContentRect(fullWidth, fullHeight);
  }

  observe(detected: ContentRect, fullWidth: number, fullHeight: number): ContentRect {
    const active = this.active ?? fullContentRect(fullWidth, fullHeight);
    const clean = clampRect(detected, fullWidth, fullHeight);
    if (rectEquals(clean, active)) {
      this.pending = null;
      this.pendingConfirmations = 0;
      return active;
    }
    if (rectCovers(clean, active)) {
      this.active = clean;
      this.pending = null;
      this.pendingConfirmations = 0;
      return clean;
    }
    if (this.pending && rectEquals(this.pending, clean)) {
      this.pendingConfirmations += 1;
    } else {
      this.pending = clean;
      this.pendingConfirmations = 1;
    }
    if (this.pendingConfirmations >= LETTERBOX_SHRINK_CONFIRMATIONS
      && this.worthCropping(clean, fullWidth, fullHeight)) {
      this.active = clean;
      this.pending = null;
      this.pendingConfirmations = 0;
      return clean;
    }
    return active;
  }

  private worthCropping(rect: ContentRect, fullWidth: number, fullHeight: number): boolean {
    if (rect.width < LETTERBOX_MIN_CONTENT_DIM || rect.height < LETTERBOX_MIN_CONTENT_DIM) return false;
    return savedFraction(rect, fullWidth, fullHeight) >= LETTERBOX_MIN_SAVED_FRAC;
  }

  reset(): void {
    this.framesSinceDetect = LETTERBOX_REDETECT_INTERVAL;
    this.active = null;
    this.pending = null;
    this.pendingConfirmations = 0;
  }
}
