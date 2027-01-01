import type { RealEsrganStagingClaim } from './realesrgan-staging-slots';

export interface RealEsrganFrameStrategy {
  encode(encoder: GPUCommandEncoder, staging: GPUBuffer, frame: number): void;
  process(claim: RealEsrganStagingClaim, frame: number, prime: Promise<boolean> | null): Promise<void>;
  invalidate?(): void;
  destroy(): void;
}
