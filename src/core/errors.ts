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
