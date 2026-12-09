import type { PipelineGpuDevice } from './pipeline-types';
import { log } from '../utils/logger';

interface RealEsrganStagingSlotOptions {
  count: number;
  size: number;
  usage: GPUBufferUsageFlags;
  label?: string;
}

export interface RealEsrganStagingClaim {
  readonly index: number;
  readonly buffer: GPUBuffer;
}

export class RealEsrganStagingSlots {
  private readonly claims: RealEsrganStagingClaim[];
  private readonly busy: boolean[];
  private readonly claimByBuffer = new Map<GPUBuffer, RealEsrganStagingClaim>();
  private pending: { claim: RealEsrganStagingClaim; frame: number } | null = null;
  private cursor = 0;

  constructor(device: PipelineGpuDevice, options: RealEsrganStagingSlotOptions) {
    const label = options.label ?? 'RealESRGAN staging';
    this.claims = Array.from({ length: options.count }, (_, index) => {
      const buffer = device.createBuffer({
        label: `${label} ${index}`,
        size: options.size,
        usage: options.usage,
      });
      const claim: RealEsrganStagingClaim = { index, buffer };
      this.claimByBuffer.set(buffer, claim);
      return claim;
    });
    this.busy = this.claims.map(() => false);
  }

  claim(): RealEsrganStagingClaim | null {
    const count = this.claims.length;
    for (let i = 0; i < count; i += 1) {
      const candidate = (this.cursor + i) % count;
      if (!this.busy[candidate]) {
        this.busy[candidate] = true;
        this.cursor = (candidate + 1) % count;
        return this.claims[candidate]!;
      }
    }
    return null;
  }

  markPending(claim: RealEsrganStagingClaim, frame: number): void {
    const previous = this.pending;
    if (previous) {
      log.warn('[RealESRGAN] staging markPending overwrote an unconsumed pending claim; releasing the stale claim');
      this.release(previous.claim);
    }
    this.pending = { claim, frame };
  }

  takePending(): { claim: RealEsrganStagingClaim; frame: number } | null {
    const pending = this.pending;
    this.pending = null;
    return pending;
  }

  releasePending(): { claim: RealEsrganStagingClaim; frame: number } | null {
    const pending = this.takePending();
    if (pending) this.release(pending.claim);
    return pending;
  }

  release(claim: RealEsrganStagingClaim): void {
    if (this.claimByBuffer.get(claim.buffer) !== claim) return;
    this.busy[claim.index] = false;
  }

  get count(): number {
    return this.claims.length;
  }

  destroy(): void {
    for (const claim of this.claims) {
      try {
        claim.buffer.destroy();
      } catch { void 0; }
    }
  }
}
