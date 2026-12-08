import type {
  NativeConfiguration,
  NativeMetricsEvent,
} from './native/protocol';
import { NATIVE_SESSION_VERSION, type NativeCaptureKind } from './background/session-recovery';

export interface PreparedVideo {
  ok: boolean;
  originalTitle?: string;
  intrinsicWidth?: number;
  intrinsicHeight?: number;
  screenAvailWidth?: number;
  screenAvailHeight?: number;
  screenAvailLeft?: number;
  screenAvailTop?: number;
  devicePixelRatio?: number;
  targetWidth?: number;
  targetHeight?: number;
  message?: string;
}

export interface PopupMeasurement {
  ok: boolean;
  innerWidth?: number;
  innerHeight?: number;
  outerWidth?: number;
  outerHeight?: number;
  devicePixelRatio?: number;
  screenAvailWidth?: number;
  screenAvailHeight?: number;
  screenAvailLeft?: number;
  screenAvailTop?: number;
  videoRect?: { left: number; top: number; width: number; height: number };
}

export interface NativeSessionRecord {
  version: typeof NATIVE_SESSION_VERSION;
  captureKind: NativeCaptureKind;
  phase: 'preparing' | 'active' | 'stopping';
  sessionId: string;
  nonce: string;
  tabId: number;
  frameId: number;
  videoId: string;
  origin: string;
  sourceUrl: string;
  topLevelUrl: string;
  sourceWindowId?: number;
  originalWindowId?: number;
  originalIndex?: number;
  originalWindowState?: chrome.windows.WindowState;
  originalWindowBounds?: { left?: number; top?: number; width?: number; height?: number };
  popupWindowId?: number;
  originalTitle?: string;
  intrinsicWidth?: number;
  intrinsicHeight?: number;
  captureWidth?: number;
  captureHeight?: number;
  targetWidth?: number;
  targetHeight?: number;
  configuration: NativeConfiguration;
  output: 'auto';
  createdAt: number;
}

export interface NativeStatusSnapshot {
  active: boolean;
  sessionId?: string;
  state?: string;
  message?: string;
  configuration?: NativeConfiguration;
  metrics?: Pick<NativeMetricsEvent, 'fps' | 'frameTimeMs' | 'droppedFrames'>;
}

export interface ActiveEnhancementRecord {
  tabId: number;
  frameId: number;
  videoId: string;
}
