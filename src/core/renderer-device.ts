import { log } from '../utils/logger';

export function isHighBitVideoFrameFormat(format: string | null | undefined): boolean {
  return /(?:P0?1[026]|I0?1[026])$/.test(format ?? '');
}

export function logAdapterInfo(adapter: GPUAdapter): void {
  try {
    const fallback = (adapter as GPUAdapter & { isFallbackAdapter?: boolean }).isFallbackAdapter;
    const sync = (adapter as GPUAdapter & { info?: GPUAdapterInfo }).info;
    const describe = (info: GPUAdapterInfo | undefined): string => info
      ? `${info.vendor} ${info.architecture} ${info.device} ${info.description}`.replace(/\s+/g, ' ').trim()
      : 'unknown';
    const suffix = typeof fallback === 'boolean' ? ` fallback=${fallback}` : '';
    if (sync) {
      log.info('[Anime4K] WebGPU adapter:', describe(sync) + suffix);
      return;
    }
    const legacy = adapter as GPUAdapter & { requestAdapterInfo?: () => Promise<GPUAdapterInfo> };
    if (typeof legacy.requestAdapterInfo === 'function') {
      void legacy.requestAdapterInfo().then(
        info => log.info('[Anime4K] WebGPU adapter:', describe(info)),
        () => log.info('[Anime4K] WebGPU adapter: unknown'),
      );
      return;
    }
    log.info('[Anime4K] WebGPU adapter: unknown');
  } catch {
    log.info('[Anime4K] WebGPU adapter: unknown');
  }
}