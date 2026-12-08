import { createAsyncSerializer } from '../shared/async-serializer';

export type BackendPhase = 'idle' | 'starting' | 'webgpu-active' | 'native-active';

export class EnhancerTransition {
  private readonly serializer = createAsyncSerializer();
  private revision = 0;
  private reconcileRevision = 0;
  private phase: BackendPhase = 'idle';
  private destroyedFlag = false;
  private switchRevision: number | null = null;
  private switchSessionId: string | null = null;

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

  begin(): number {
    this.revision += 1;
    this.phase = 'starting';
    return this.revision;
  }

  transition(work: (revision: number) => Promise<void>): Promise<void> {
    const revision = this.begin();
    return work(revision);
  }

  enqueue(operation: () => Promise<void>): Promise<void> {
    return this.serializer(operation);
  }

  isCurrent(revision: number): boolean {
    return revision === this.revision;
  }

  invalidate(): void {
    this.revision += 1;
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

  beginReconcile(): number {
    this.reconcileRevision += 1;
    return this.reconcileRevision;
  }

  isReconcileCurrent(token: number): boolean {
    return token === this.reconcileRevision;
  }

  invalidateReconcile(): void {
    this.reconcileRevision += 1;
  }

  currentReconcileToken(): number {
    return this.reconcileRevision;
  }

  armNativeSwitch(revision: number, sessionId: string | null): void {
    this.switchRevision = revision;
    this.switchSessionId = sessionId;
  }

  isAbandonedSwitchCurrent(): boolean {
    return this.switchRevision !== null && this.switchRevision === this.revision;
  }

  abandonsNativeSwitch(sessionId: unknown): boolean {
    return this.switchSessionId !== null && sessionId === this.switchSessionId;
  }

  clearNativeSwitch(revision?: number): void {
    if (revision === undefined || this.switchRevision === revision) {
      this.switchRevision = null;
    }
    this.switchSessionId = null;
  }
}
