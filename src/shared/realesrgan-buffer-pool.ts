export class RealEsrganBufferPool {
  private readonly buffers = new Map<number, ArrayBuffer[]>();
  private pooledBytes = 0;

  constructor(
    private readonly maxPerSize = 2,
    private readonly maxTotalBytes = Number.POSITIVE_INFINITY,
  ) {}

  acquire(byteLength: number): ArrayBuffer {
    const list = this.buffers.get(byteLength);
    const buffer = list?.pop();
    if (buffer !== undefined) {
      this.pooledBytes -= buffer.byteLength;
      return buffer;
    }
    return new ArrayBuffer(byteLength);
  }

  release(buffer: ArrayBuffer): void {
    const canPool = this.pooledBytes + buffer.byteLength <= this.maxTotalBytes;
    const list = this.buffers.get(buffer.byteLength);
    if (list) {
      if (list.includes(buffer)) return;
      if (list.length < this.maxPerSize && canPool) {
        list.push(buffer);
        this.pooledBytes += buffer.byteLength;
      }
      return;
    }
    if (this.maxPerSize > 0 && canPool) {
      this.buffers.set(buffer.byteLength, [buffer]);
      this.pooledBytes += buffer.byteLength;
    }
  }

  get pooledCount(): number {
    let count = 0;
    for (const list of this.buffers.values()) count += list.length;
    return count;
  }

  clear(): void {
    this.buffers.clear();
    this.pooledBytes = 0;
  }
}
