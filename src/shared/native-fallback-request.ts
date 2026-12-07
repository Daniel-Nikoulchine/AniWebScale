import { isNativeConfiguration } from '../native/protocol';
import type { NativeConfiguration } from '../native/protocol';

export const FALLBACK_REASONS = [
  'eme',
  'security-error',
  'webgpu-unavailable',
  'video-frame-import-failed',
  'native-selected',
] as const;

export type NativeFallbackReason = (typeof FALLBACK_REASONS)[number];

export interface NativeFallbackRequest {
  type: 'NATIVE_FALLBACK_REQUEST';
  videoId: string;
  configuration: NativeConfiguration;
  videoRect: {
    x: number;
    y: number;
    width: number;
    height: number;
    devicePixelRatio: number;
  };
}

export function isNativeFallbackRequest(value: unknown): value is NativeFallbackRequest {
  if (!value || typeof value !== 'object') return false;
  const request = value as Partial<NativeFallbackRequest>;
  const rect = request.videoRect;
  return request.type === 'NATIVE_FALLBACK_REQUEST'
    && typeof request.videoId === 'string'
    && request.videoId.length > 0
    && request.videoId.length <= 128
    && isNativeConfiguration(request.configuration)
    && !!rect
    && [rect.x, rect.y, rect.width, rect.height, rect.devicePixelRatio]
      .every(component => typeof component === 'number' && Number.isFinite(component))
    && rect.width >= 0
    && rect.height >= 0
    && rect.devicePixelRatio > 0;
}
