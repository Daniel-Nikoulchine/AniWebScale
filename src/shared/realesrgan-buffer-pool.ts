export class RealEsrganBufferPool {
  private readonly buffers = new Map<number, ArrayBuffer[]>();
  private readonly pooled = new Set<ArrayBuffer>();
  private readonly recency = new Set<ArrayBuffer>();
  private pooledBytes = 0;

  constructor(
    private readonly maxPerSize = 2,
    private readonly maxTotalBytes = Number.POSITIVE_INFINITY,
  ) {}

  acquire(byteLength: number): ArrayBuffer {
    const list = this.buffers.get(byteLength);
    const buffer = list?.pop();
    if (buffer !== undefined) {
      this.pooled.delete(buffer);
      this.recency.delete(buffer);
      this.pooledBytes -= buffer.byteLength;
      return buffer;
    }
    return new ArrayBuffer(byteLength);
  }

  release(buffer: ArrayBuffer): void {
    if (this.pooled.has(buffer)) return;
    if (this.maxPerSize <= 0 || buffer.byteLength > this.maxTotalBytes) return;
    const evictFor = (): void => {
      for (const candidate of this.recency) {
        this.remove(candidate);
        if (this.pooledBytes + buffer.byteLength <= this.maxTotalBytes) return;
      }
    };
    if (this.pooledBytes + buffer.byteLength > this.maxTotalBytes) evictFor();
    if (this.pooledBytes + buffer.byteLength > this.maxTotalBytes) return;
    const list = this.buffers.get(buffer.byteLength);
    if (list) {
      if (list.length >= this.maxPerSize) return;
      list.push(buffer);
    } else {
      this.buffers.set(buffer.byteLength, [buffer]);
    }
    this.pooled.add(buffer);
    this.recency.add(buffer);
    this.pooledBytes += buffer.byteLength;
  }

  private remove(buffer: ArrayBuffer): void {
    const list = this.buffers.get(buffer.byteLength);
    if (list) {
      const index = list.indexOf(buffer);
      if (index >= 0) list.splice(index, 1);
      if (list.length === 0) this.buffers.delete(buffer.byteLength);
    }
    this.pooled.delete(buffer);
    this.recency.delete(buffer);
    this.pooledBytes -= buffer.byteLength;
  }

  clear(): void {
    this.buffers.clear();
    this.pooled.clear();
    this.recency.clear();
    this.pooledBytes = 0;
  }
}

export class RealEsrganBufferLease {
  private readonly buffers: ArrayBuffer[] = [];

  constructor(private readonly pool: RealEsrganBufferPool) {}

  acquire(byteLength: number): ArrayBuffer {
    const buffer = this.pool.acquire(byteLength);
    this.buffers.push(buffer);
    return buffer;
  }

  release(): void {
    for (const buffer of this.buffers.splice(0)) this.pool.release(buffer);
  }
}
