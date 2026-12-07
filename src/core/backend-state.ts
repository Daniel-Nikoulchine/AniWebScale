export type BackendPhase = 'idle' | 'starting' | 'webgpu-active' | 'native-active';

export class BackendState {
  private phase: BackendPhase = 'idle';
  private destroyedFlag = false;

  get destroyed(): boolean {
    return this.destroyedFlag;
  }

  get isBusy(): boolean {
    return this.phase !== 'idle';
  }

  get isActive(): boolean {
    return this.phase === 'webgpu-active' || this.phase === 'native-active';
  }

  get isNativeActive(): boolean {
    return this.phase === 'native-active';
  }

  get isWebGPUActive(): boolean {
    return this.phase === 'webgpu-active';
  }

  get isStarting(): boolean {
    return this.phase === 'starting';
  }

  beginTransition(): void {
    this.phase = 'starting';
  }

  destroy(): void {
    this.destroyedFlag = true;
    this.phase = 'idle';
  }

  markWebGPUActive(): void {
    if (this.destroyedFlag) return;
    this.phase = 'webgpu-active';
  }

  markNativeActive(): void {
    if (this.destroyedFlag) return;
    this.phase = 'native-active';
  }

  markIdle(): void {
    this.phase = 'idle';
  }

}
