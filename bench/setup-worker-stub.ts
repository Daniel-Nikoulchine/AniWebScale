if (!(globalThis as unknown as { self?: unknown }).self) {
  (globalThis as unknown as { self: unknown }).self = {
    postMessage: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
  };
}
