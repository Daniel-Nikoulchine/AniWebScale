import { describe, expect, it, vi } from 'vitest';
import { EnhancerTransition } from '../src/core/enhancer-transition';

describe('EnhancerTransition phase', () => {
  it('starts idle and not busy', () => {
    const transitions = new EnhancerTransition();
    expect(transitions.isBusy).toBe(false);
    expect(transitions.isStarting).toBe(false);
    expect(transitions.isActive).toBe(false);
    expect(transitions.isNativeActive).toBe(false);
    expect(transitions.isWebGPUActive).toBe(false);
  });

  it('begin marks starting and returns a fresh revision', () => {
    const transitions = new EnhancerTransition();
    const first = transitions.begin();
    expect(transitions.isStarting).toBe(true);
    expect(transitions.isBusy).toBe(true);
    const second = transitions.begin();
    expect(transitions.isStarting).toBe(true);
    expect(second).toBeGreaterThan(first);
    expect(transitions.isCurrent(first)).toBe(false);
    expect(transitions.isCurrent(second)).toBe(true);
  });

  it('commits to webgpu-active and native-active phases', () => {
    const transitions = new EnhancerTransition();
    transitions.begin();
    transitions.markWebGPUActive();
    expect(transitions.isWebGPUActive).toBe(true);
    expect(transitions.isActive).toBe(true);
    expect(transitions.isNativeActive).toBe(false);

    transitions.begin();
    transitions.markNativeActive();
    expect(transitions.isNativeActive).toBe(true);
    expect(transitions.isWebGPUActive).toBe(false);
    expect(transitions.isActive).toBe(true);
  });

  it('markIdle and destroy return to idle', () => {
    const transitions = new EnhancerTransition();
    transitions.begin();
    transitions.markNativeActive();
    transitions.markIdle();
    expect(transitions.isBusy).toBe(false);
    expect(transitions.isStarting).toBe(false);

    transitions.begin();
    transitions.markWebGPUActive();
    transitions.destroy();
    expect(transitions.isBusy).toBe(false);
    transitions.markNativeActive();
    expect(transitions.isNativeActive).toBe(false);
  });
});

describe('EnhancerTransition revisions and queue', () => {
  it('runs queued transitions in order and continues after failure', async () => {
    const transitions = new EnhancerTransition();
    const events: string[] = [];

    const first = transitions.enqueue(async () => {
      events.push('first:start');
      await Promise.resolve();
      events.push('first:end');
      throw new Error('first failed');
    });
    const second = transitions.enqueue(async () => {
      events.push('second');
    });

    await expect(first).rejects.toThrow('first failed');
    await expect(second).resolves.toBeUndefined();
    expect(events).toEqual(['first:start', 'first:end', 'second']);
  });

  it('invalidates the active transition on invalidate', () => {
    const transitions = new EnhancerTransition();
    const revision = transitions.begin();
    transitions.invalidate();
    expect(transitions.isCurrent(revision)).toBe(false);
  });

  it('transition supersedes in-flight work immediately', async () => {
    const transitions = new EnhancerTransition();
    const events: string[] = [];
    let releaseFirst!: () => void;
    const gate = new Promise<void>(resolve => { releaseFirst = resolve; });

    const first = transitions.enqueue(async () => {
      const revision = transitions.begin();
      events.push('first:start');
      await gate;
      events.push(`first:after-wait:${transitions.isCurrent(revision)}`);
    });
    await vi.waitFor(() => expect(events).toEqual(['first:start']));

    const second = transitions.transition(async revision => {
      events.push(`second:${transitions.isCurrent(revision)}`);
    });
    releaseFirst();
    await Promise.all([first, second]);
    expect(events).toEqual(['first:start', 'second:true', 'first:after-wait:false']);
  });

  it('transition runs inline when re-entered from a running operation', async () => {
    const transitions = new EnhancerTransition();
    const events: string[] = [];

    await transitions.enqueue(async () => {
      events.push('outer:start');
      await transitions.transition(async revision => {
        events.push(`inner:${transitions.isCurrent(revision)}`);
      });
      events.push('outer:end');
    });

    expect(events).toEqual(['outer:start', 'inner:true', 'outer:end']);
  });

  it('keeps the reconcile token separate from transition revisions', () => {
    const transitions = new EnhancerTransition();
    transitions.begin();
    const transition = transitions.begin();
    const reconcile = transitions.beginReconcile();

    expect(transitions.isReconcileCurrent(reconcile)).toBe(true);
    expect(transitions.isCurrent(reconcile)).toBe(false);
    expect(transitions.isReconcileCurrent(transition)).toBe(false);
    expect(transitions.currentReconcileToken()).toBe(reconcile);
  });

  it('invalidates earlier reconcile tokens when a newer reconcile begins or is invalidated', () => {
    const transitions = new EnhancerTransition();
    const first = transitions.beginReconcile();
    const second = transitions.beginReconcile();
    expect(transitions.isReconcileCurrent(first)).toBe(false);
    expect(transitions.isReconcileCurrent(second)).toBe(true);

    transitions.invalidateReconcile();
    expect(transitions.isReconcileCurrent(second)).toBe(false);
    expect(transitions.currentReconcileToken()).toBeGreaterThan(second);
  });
});

describe('EnhancerTransition native switch', () => {
  it('arms a native switch that is current while its revision is live', () => {
    const transitions = new EnhancerTransition();
    const revision = transitions.begin();
    transitions.armNativeSwitch(revision, 'session-old');

    expect(transitions.isAbandonedSwitchCurrent()).toBe(true);
    expect(transitions.abandonsNativeSwitch('session-old')).toBe(true);
    expect(transitions.abandonsNativeSwitch('session-new')).toBe(false);
    expect(transitions.abandonsNativeSwitch(undefined)).toBe(false);
  });

  it('reports an armed native switch stale once a newer transition begins', () => {
    const transitions = new EnhancerTransition();
    transitions.armNativeSwitch(transitions.begin(), 'session-old');
    transitions.begin();

    expect(transitions.isAbandonedSwitchCurrent()).toBe(false);
    expect(transitions.abandonsNativeSwitch('session-old')).toBe(true);
  });

  it('clear with a mismatched revision clears the session only', () => {
    const transitions = new EnhancerTransition();
    const revision = transitions.begin();
    transitions.armNativeSwitch(revision, 'session-old');

    transitions.clearNativeSwitch(revision + 1);

    expect(transitions.isAbandonedSwitchCurrent()).toBe(true);
    expect(transitions.abandonsNativeSwitch('session-old')).toBe(false);
  });

  it('clear without a revision clears everything', () => {
    const transitions = new EnhancerTransition();
    transitions.armNativeSwitch(transitions.begin(), 'session-old');

    transitions.clearNativeSwitch();

    expect(transitions.isAbandonedSwitchCurrent()).toBe(false);
    expect(transitions.abandonsNativeSwitch('session-old')).toBe(false);
  });
});
