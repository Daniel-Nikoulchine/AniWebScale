export interface FrameGenerationHistory {
  seed(encoder: GPUCommandEncoder): void;
  capture(encoder: GPUCommandEncoder): void;
  swap(): void;
}
