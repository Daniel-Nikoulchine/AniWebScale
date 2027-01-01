import { describe, expect, it, vi } from 'vitest';
import { EnhancerTransition } from '../src/core/enhancer-transition';
import type { Renderer } from '../src/core/renderer';
import { deferred } from './enhancer-harness';

const renderer = {} as Renderer;

describe('EnhancerTransition backend', () => {
  it('starts idle', () => {
    const transitions = new EnhancerTransition();
    expect(transitions.isActive).toBe(false);
    expect(transitions.isPending).toBe(false);
    expect(transitions.renderer).toBeNull();
    expect(transitions.nativeSessionId).toBeNull();
  });

  it('exposes exactly the activated backend', () => {
    const transitions = new EnhancerTransition();
    transitions.activate({ kind: 'webgpu', renderer });
    expect(transitions.isWebGPUActive).toBe(true);
    expect(transitions.renderer).toBe(renderer);
    expect(transitions.nativeSessionId).toBeNull();

    transitions.activate({ kind: 'native', sessionId: 'session-1' });
    expect(transitions.isNativeActive).toBe(true);
    expect(transitions.renderer).toBeNull();
    expect(transitions.nativeSessionId).toBe('session-1');
  });

  it('hands the released backend to the caller once', () => {
    const transitions = new EnhancerTransition();
    transitions.activate({ kind: 'native', sessionId: 'session-1' });
    expect(transitions.release()).toEqual({ kind: 'native', sessionId: 'session-1' });
    expect(transitions.release()).toBeNull();
    expect(transitions.isActive).toBe(false);
  });

  it('keeps the active backend known while a transition is pending', async () => {
    const transitions = new EnhancerTransition();
    transitions.activate({ kind: 'native', sessionId: 'session-1' });
    await transitions.supersede(async () => {
      await Promise.resolve();
      expect(transitions.isPending).toBe(true);
      expect(transitions.nativeSessionId).toBe('session-1');
    });
    expect(transitions.isPending).toBe(false);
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

  it('supersedes queued work immediately without waiting for it', async () => {
    const transitions = new EnhancerTransition();
    const events: string[] = [];
    const gate = deferred<void>();

    const first = transitions.enqueue(() => transitions.supersede(async revision => {
      events.push('first:start');
      await gate.promise;
      events.push(`first:after-wait:${transitions.isCurrent(revision)}`);
    }));
    await vi.waitFor(() => expect(events).toEqual(['first:start']));

    const second = transitions.supersede(async revision => {
      events.push(`second:${transitions.isCurrent(revision)}`);
    });
    gate.resolve();
    await Promise.all([first, second]);
    expect(events).toEqual(['first:start', 'second:true', 'first:after-wait:false']);
  });

  it('runs inline when superseding from inside a queued operation', async () => {
    const transitions = new EnhancerTransition();
    const events: string[] = [];

    await transitions.enqueue(async () => {
      events.push('outer:start');
      await transitions.supersede(async revision => {
        events.push(`inner:${transitions.isCurrent(revision)}`);
      });
      events.push('outer:end');
    });

    expect(events).toEqual(['outer:start', 'inner:true', 'outer:end']);
  });

  it('stays pending for the newest transition when a superseded one finishes', async () => {
    const transitions = new EnhancerTransition();
    const older = deferred<void>();
    const newer = deferred<void>();
    const first = transitions.supersede(() => older.promise);
    const second = transitions.supersede(() => newer.promise);

    older.resolve();
    await first;
    expect(transitions.isPending).toBe(true);
    newer.resolve();
    await second;
    expect(transitions.isPending).toBe(false);
  });

  it('is no longer pending after a failed transition', async () => {
    const transitions = new EnhancerTransition();
    await expect(transitions.supersede(() => Promise.reject(new Error('failed')))).rejects.toThrow('failed');
    expect(transitions.isPending).toBe(false);
  });

  it('treats every revision as stale once closed', async () => {
    const transitions = new EnhancerTransition();
    await transitions.supersede(async revision => {
      expect(transitions.isCurrent(revision)).toBe(true);
      transitions.close();
      expect(transitions.isCurrent(revision)).toBe(false);
    });
  });

  it('invalidates earlier reconcile tokens when a newer reconcile begins or is invalidated', () => {
    const transitions = new EnhancerTransition();
    const first = transitions.beginReconcile();
    const second = transitions.beginReconcile();
    expect(transitions.isReconcileCurrent(first)).toBe(false);
    expect(transitions.isReconcileCurrent(second)).toBe(true);

    transitions.invalidateReconcile();
    expect(transitions.isReconcileCurrent(second)).toBe(false);
  });
});
