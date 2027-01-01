import { createAsyncSerializer } from '../shared/async-serializer';
import type { Renderer } from './renderer';

type ActiveBackend =
  | { kind: 'webgpu'; renderer: Renderer }
  | { kind: 'native'; sessionId: string };

export class EnhancerTransition {
  private readonly serializer = createAsyncSerializer();
  private active: ActiveBackend | null = null;
  private revision = 0;
  private pendingRevision: number | null = null;
  private reconcileRevision = 0;
  private closed = false;

  get isActive(): boolean {
    return this.active !== null;
  }

  get isNativeActive(): boolean {
    return this.active?.kind === 'native';
  }

  get isWebGPUActive(): boolean {
    return this.active?.kind === 'webgpu';
  }

  get isPending(): boolean {
    return this.pendingRevision !== null;
  }

  get renderer(): Renderer | null {
    return this.active?.kind === 'webgpu' ? this.active.renderer : null;
  }

  get nativeSessionId(): string | null {
    return this.active?.kind === 'native' ? this.active.sessionId : null;
  }

  async supersede(work: (revision: number) => Promise<void>): Promise<void> {
    this.revision += 1;
    const revision = this.revision;
    this.pendingRevision = revision;
    try {
      await work(revision);
    } finally {
      if (this.pendingRevision === revision) this.pendingRevision = null;
    }
  }

  enqueue(operation: () => Promise<void>): Promise<void> {
    return this.serializer(operation);
  }

  isCurrent(revision: number): boolean {
    return !this.closed && revision === this.revision;
  }

  activate(backend: ActiveBackend): void {
    this.active = backend;
    this.pendingRevision = null;
  }

  release(): ActiveBackend | null {
    const released = this.active;
    this.active = null;
    return released;
  }

  settleIdle(): void {
    this.pendingRevision = null;
  }

  close(): void {
    this.closed = true;
    this.pendingRevision = null;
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
}
