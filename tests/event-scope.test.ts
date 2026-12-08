import { describe, expect, it, vi } from 'vitest';
import { EventScope } from '../src/shared/event-scope';

describe('EventScope', () => {
  it('removes registered listeners when disposed', () => {
    const target = new EventTarget();
    const handler = vi.fn();
    const scope = new EventScope();

    scope.on(target, 'change', handler);
    target.dispatchEvent(new Event('change'));
    scope.dispose();
    target.dispatchEvent(new Event('change'));

    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('removes listeners once even when disposed twice', () => {
    const target = new EventTarget();
    const removeSpy = vi.spyOn(target, 'removeEventListener');
    const scope = new EventScope();
    scope.on(target, 'change', vi.fn());

    scope.dispose();
    scope.dispose();

    expect(removeSpy).toHaveBeenCalledOnce();
  });

  it('disposes the remaining listeners when a remover throws', () => {
    const failing = new EventTarget();
    vi.spyOn(failing, 'removeEventListener').mockImplementation(() => { throw new Error('remove boom'); });
    const target = new EventTarget();
    const handler = vi.fn();
    const scope = new EventScope();
    scope.on(failing, 'change', vi.fn());
    scope.on(target, 'change', handler);

    expect(() => scope.dispose()).toThrow('remove boom');
    target.dispatchEvent(new Event('change'));
    expect(handler).not.toHaveBeenCalled();
  });
});
