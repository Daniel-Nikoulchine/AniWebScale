import type {
  NativeConfiguration,
} from './native/protocol';
import { NATIVE_SESSION_VERSION } from './shared/native-session-recovery';

export interface PreparedVideo {
  ok: boolean;
  originalTitle?: string | undefined;
  intrinsicWidth?: number;
  intrinsicHeight?: number;
  targetWidth?: number;
  targetHeight?: number;
  message?: string;
}

export interface PopupMeasurement {
  ok: boolean;
  innerWidth?: number;
  innerHeight?: number;
  devicePixelRatio?: number;
  videoRect?: { left: number; top: number; width: number; height: number };
}

export interface NativeSessionRecord {
  version: typeof NATIVE_SESSION_VERSION;
  phase: 'preparing' | 'active' | 'stopping';
  sessionId: string;
  nonce: string;
  tabId: number;
  frameId: number;
  videoId: string;
  sourceWindowId?: number;
  originalTitle?: string | undefined;
  configuration: NativeConfiguration;
}

export interface ActiveEnhancementRecord {
  tabId: number;
  frameId: number;
  videoId: string;
}
