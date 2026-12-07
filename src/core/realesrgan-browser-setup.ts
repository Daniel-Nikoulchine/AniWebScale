import { RealEsrganSessionFactory, type RealEsrganSessionConfig } from './realesrgan-session';

export interface RealEsrganBrowserSetupPrimitives {
  resolveModelUrl: (fileName: string) => string;
  modelAssetExists: (fileName: string) => Promise<boolean>;
  cores?: number;
}

export function createRealEsrganBrowserSession(
  primitives: RealEsrganBrowserSetupPrimitives,
): RealEsrganSessionFactory {
  const cores = primitives.cores
    ?? (typeof navigator !== 'undefined' && navigator.hardwareConcurrency > 0
      ? navigator.hardwareConcurrency
      : 4);
  const threading = { numThreads: Math.min(16, cores) };
  const execution = { preferFloat16: false, preferInt8: true };

  const config: RealEsrganSessionConfig = {
    resolveModelUrl: primitives.resolveModelUrl,
    modelAssetExists: primitives.modelAssetExists,
    threading,
    execution,
  };
  return new RealEsrganSessionFactory(config);
}

let configured: Promise<RealEsrganSessionFactory> | null = null;

export function setupRealEsrganBrowserRuntime(): Promise<RealEsrganSessionFactory> {
  if (configured) return configured;
  configured = (async () => {
    const ort = await import('onnxruntime-web');
    ort.env.wasm.wasmPaths = chrome.runtime.getURL('ort/');

    return createRealEsrganBrowserSession({
      resolveModelUrl: fileName => chrome.runtime.getURL(`models/realesrgan/${fileName}`),
      modelAssetExists: async fileName => {
        try {
          const response = await fetch(chrome.runtime.getURL(`models/realesrgan/${fileName}`), {
            method: 'HEAD',
          });
          return response.ok;
        } catch {
          return false;
        }
      },
    });
  })();
  void configured.catch(() => { configured = null; });
  return configured;
}
