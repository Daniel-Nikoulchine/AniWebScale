export class NativeSwitchLedger {
  private revision: number | null = null;
  private sessionId: string | null = null;

  arm(revision: number, sessionId: string | null): void {
    this.revision = revision;
    this.sessionId = sessionId;
  }

  isCurrent(isRevisionCurrent: (revision: number) => boolean): boolean {
    return this.revision !== null && isRevisionCurrent(this.revision);
  }

  abandons(sessionId: unknown): boolean {
    return this.sessionId !== null && sessionId === this.sessionId;
  }

  clear(revision?: number): void {
    if (revision === undefined || this.revision === revision) {
      this.revision = null;
    }
    this.sessionId = null;
  }
}
