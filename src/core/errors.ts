class RendererError extends Error {
  public cause?: Error;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'RendererError';
    if (options?.cause instanceof Error) {
      this.cause = options.cause;
    }
  }
}

export class RendererInitializationError extends RendererError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'RendererInitializationError';
  }
}

export class RendererRuntimeError extends RendererError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'RendererRuntimeError';
  }
}

export class RendererGpuFaultError extends RendererError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'RendererGpuFaultError';
  }
}

export function isGpuFault(error: unknown): boolean {
  let current: unknown = error;
  while (current instanceof Error) {
    if (current instanceof RendererGpuFaultError) return true;
    current = current.cause;
  }
  return false;
}
