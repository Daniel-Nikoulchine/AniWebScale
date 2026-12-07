
export const NATIVE_POINTER_EVENT_TYPES = ['move', 'down', 'up', 'wheel'] as const;

export type NativePointerEventType = (typeof NATIVE_POINTER_EVENT_TYPES)[number];

export function isNativePointerEventType(value: unknown): value is NativePointerEventType {
  return typeof value === 'string' && (NATIVE_POINTER_EVENT_TYPES as readonly string[]).includes(value);
}

export interface NativePointerPayload {
  event: NativePointerEventType;
  x: number;
  y: number;
  button?: number;
  buttons?: number;
  deltaX?: number;
  deltaY?: number;
  shiftKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
}

export function isNativePointerEventPayload(value: unknown): value is NativePointerPayload {
  if (!value || typeof value !== 'object') return false;
  const payload = value as Record<string, unknown>;
  return isNativePointerEventType(payload.event)
    && typeof payload.x === 'number' && Number.isFinite(payload.x) && payload.x >= 0 && payload.x <= 1
    && typeof payload.y === 'number' && Number.isFinite(payload.y) && payload.y >= 0 && payload.y <= 1;
}

function optionalFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function optionalBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

export function parseNativePointerPayload(value: unknown): NativePointerPayload | null {
  if (!isNativePointerEventPayload(value)) return null;
  return {
    event: value.event,
    x: value.x,
    y: value.y,
    ...(optionalFiniteNumber(value.button) !== undefined ? { button: value.button } : {}),
    ...(optionalFiniteNumber(value.buttons) !== undefined ? { buttons: value.buttons } : {}),
    ...(optionalFiniteNumber(value.deltaX) !== undefined ? { deltaX: value.deltaX } : {}),
    ...(optionalFiniteNumber(value.deltaY) !== undefined ? { deltaY: value.deltaY } : {}),
    ...(optionalBoolean(value.shiftKey) !== undefined ? { shiftKey: value.shiftKey } : {}),
    ...(optionalBoolean(value.ctrlKey) !== undefined ? { ctrlKey: value.ctrlKey } : {}),
    ...(optionalBoolean(value.altKey) !== undefined ? { altKey: value.altKey } : {}),
  };
}

export function clampNativePointerCoords(x: number, y: number): { x: number; y: number } {
  return {
    x: Math.min(1, Math.max(0, Number.isFinite(x) ? x : 0)),
    y: Math.min(1, Math.max(0, Number.isFinite(y) ? y : 0)),
  };
}
