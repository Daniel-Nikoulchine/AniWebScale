import { log } from '../utils/logger';
export function createAsyncSerializer(): <T>(operation: () => Promise<T>) => Promise<T> {
  let chain: Promise<unknown> = Promise.resolve();
  return function serialized<T>(operation: () => Promise<T>): Promise<T> {
    const result = chain.then(operation, operation);
    chain = result.then(() => undefined, () => undefined);
    return result;
  };
}

export function fireAndForget(promise: Promise<unknown>, scope: string, label: string): void {
  promise.catch(error => {
    log.warn(`[${scope}] ${label} failed:`, error);
  });
}
