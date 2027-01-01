import type { RealEsrganFrameResult } from './realesrgan-runner';

const MAX_RETAINED_BYTES = 32 * 1024 * 1024;
const MAX_FRAMES = 3;

interface Entry {
  input: Uint32Array;
  result: Promise<RealEsrganFrameResult>;
}

function identicalPixels(a: Uint32Array, b: Uint32Array): boolean {
  if (a.length !== b.length) return false;
  const stride = Math.max(1, a.length >>> 6);
  for (let i = 0; i < a.length; i += stride) {
    if (a[i] !== b[i]) return false;
  }
  let i = 0;
  for (; i + 3 < a.length; i += 4) {
    if (a[i] !== b[i] || a[i + 1] !== b[i + 1] || a[i + 2] !== b[i + 2] || a[i + 3] !== b[i + 3]) {
      return false;
    }
  }
  for (; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export class NativeFrameCache {
  private geometry = '';
  private readonly entries: Entry[] = [];

  run(
    rgba: Uint8Array,
    width: number,
    height: number,
    targetWidth: number,
    targetHeight: number,
    infer: () => Promise<RealEsrganFrameResult>,
  ): Promise<RealEsrganFrameResult> {
    const geometry = `${width}x${height}/${targetWidth}x${targetHeight}`;
    if (this.geometry !== geometry) {
      this.clear();
      this.geometry = geometry;
    }
    const targeted = targetWidth > 0 && targetHeight > 0;
    const outWidth = targeted ? targetWidth : width * 4;
    const outHeight = targeted ? targetHeight : height * 4;
    const outputBytes = outWidth * outHeight * 4;
    const limit = Math.min(MAX_FRAMES, Math.floor(MAX_RETAINED_BYTES / (rgba.byteLength + outputBytes)));
    if (!limit || rgba.byteOffset % 4 || rgba.byteLength !== width * height * 4) return infer();
    const input = new Uint32Array(rgba.buffer, rgba.byteOffset, rgba.byteLength / 4);
    const index = this.entries.findIndex(entry => identicalPixels(input, entry.input));
    if (index >= 0) {
      const hit = this.entries[index]!;
      if (index > 0) {
        this.entries.splice(index, 1);
        this.entries.unshift(hit);
      }
      return hit.result;
    }
    const saved = this.entries.length >= limit ? this.entries.pop()!.input : new Uint32Array(input.length);
    saved.set(input);
    const entry = { input: saved, result: infer() };
    this.entries.unshift(entry);
    const discard = (): void => {
      const position = this.entries.indexOf(entry);
      if (position >= 0) this.entries.splice(position, 1);
    };
    void entry.result.then(result => {
      if (result.width !== outWidth || result.height !== outHeight
        || (!result.patch && result.data.byteLength !== outputBytes)) discard();
    }, discard);
    return entry.result;
  }

  clear(): void {
    this.entries.length = 0;
  }
}
