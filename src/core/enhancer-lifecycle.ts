import { createAsyncSerializer } from '../shared/async-serializer';

export class EnhancerLifecycle {
  private readonly serializer = createAsyncSerializer();
  private revision = 0;
  private reconcileRevision = 0;

  enqueue(operation: () => Promise<void>): Promise<void> {
    return this.serializer(operation);
  }

  transition(work: (revision: number) => Promise<void>): Promise<void> {
    const revision = this.begin();
    return work(revision);
  }

  begin(): number {
    this.revision += 1;
    return this.revision;
  }

  isCurrent(revision: number): boolean {
    return revision === this.revision;
  }

  invalidate(): void {
    this.revision += 1;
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
}
