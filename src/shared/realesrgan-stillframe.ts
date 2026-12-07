
export const STILLFRAME_HASH_STRIDE = 16;
export const STILLFRAME_HOLD_AFTER = 3;

export function hashFrameBytes(bytes: Uint8Array): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i += STILLFRAME_HASH_STRIDE) {
    hash ^= bytes[i]!;
    hash = Math.imul(hash, 0x01000193);
  }
  hash ^= bytes.length & 0xff;
  hash = Math.imul(hash, 0x01000193);
  hash ^= (bytes.length >>> 8) & 0xff;
  hash = Math.imul(hash, 0x01000193);
  return hash >>> 0;
}

export class StillframeTracker {
  private lastHash: number | null = null;
  private lastGeometry: string | null = null;
  private runLength = 0;

  observe(hash: number, geometryKey: string): number {
    if (hash === this.lastHash && geometryKey === this.lastGeometry) {
      this.runLength += 1;
    } else {
      this.lastHash = hash;
      this.lastGeometry = geometryKey;
      this.runLength = 1;
    }
    return this.runLength;
  }

  reset(): void {
    this.lastHash = null;
    this.lastGeometry = null;
    this.runLength = 0;
  }
}
