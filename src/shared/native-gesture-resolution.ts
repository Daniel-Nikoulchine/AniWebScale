import { selectNativeSurfacePointerAction } from './native-pointer-controls';
import {
  selectPointerMediaFallback,
  type PointerFallbackCommand,
} from './pointer-fallback';

export interface NativeGestureInput {
  event: 'move' | 'down' | 'up' | 'wheel';
  button: number;
  buttons: number;
  normalizedX: number;
  normalizedY: number;
  deltaY: number;
  duration: number;
  currentTime: number;
  volume: number;
  descriptor: string;
  targetIsVideo: boolean;
  targetRatioX: number;
  interactiveTarget: boolean;
  hasIsolation: boolean;
  scrubbing: boolean;
}

export type NativeGestureResolution =
  | { kind: 'seek'; seekTime?: number; scrubbing: boolean }
  | { kind: 'suppress-fullscreen-control'; notify: boolean; scrubbing: boolean }
  | { kind: 'synthesize'; fallback: PointerFallbackCommand | null; scrubbing: boolean };

const FULLSCREEN_CONTROL_PATTERN = /fullscreen|full-screen|enter-full|exit-full/i;

export function resolveNativePointerGesture(
  input: NativeGestureInput,
): NativeGestureResolution {
  let scrubbing = input.scrubbing;

  if (input.hasIsolation && (scrubbing || !input.interactiveTarget)) {
    const surfaceAction = selectNativeSurfacePointerAction({
      event: input.event,
      button: input.button,
      buttons: input.buttons,
      normalizedX: input.normalizedX,
      normalizedY: input.normalizedY,
      duration: input.duration,
      scrubbing,
    });
    scrubbing = surfaceAction.scrubbing;
    if (surfaceAction.consume) {
      return { kind: 'seek', seekTime: surfaceAction.seekTime, scrubbing };
    }
  }

  const fallback = selectPointerMediaFallback({
    event: input.event,
    button: input.button,
    descriptor: input.descriptor,
    targetIsVideo: input.targetIsVideo,
    targetRatioX: input.targetRatioX,
    deltaY: input.deltaY,
    duration: input.duration,
    currentTime: input.currentTime,
    volume: input.volume,
  });

  if (input.hasIsolation && !fallback && !scrubbing
      && FULLSCREEN_CONTROL_PATTERN.test(input.descriptor)) {
    return {
      kind: 'suppress-fullscreen-control',
      notify: input.event === 'up',
      scrubbing,
    };
  }

  return { kind: 'synthesize', fallback, scrubbing };
}
