import type { NativeMediaCommandName } from '../native/protocol';

type DirectMediaCommand = Exclude<NativeMediaCommandName, 'play' | 'pause'>;

interface PointerFallbackInput {
  event: 'move' | 'down' | 'up' | 'wheel';
  button: number;
  descriptor: string;
  targetIsVideo: boolean;
  targetRatioX: number;
  deltaY: number;
  duration: number;
  currentTime: number;
  volume: number;
}

export interface PointerFallbackCommand {
  command: DirectMediaCommand;
  value?: number;
}

const PLAYBACK_WORD = /^(?:toggle|btn|button)?(?:un)?(?:play|pause|playpause)(?:btn|button|toggle|icon)?$/;
const MUTE_WORD = /^(?:toggle)?(?:un)?mute(?:btn|button|toggle|icon)?$/;
const SLIDER_WORD = /slider|^range$|^progress(?!ive)|scrub|timeline|^seek/;
const SEEK_STEP_WORD = /^(?:seek)?(?:forward|forwards|backward|backwards|back|rewind)$/;

function descriptorWords(descriptor: string): string[] {
  return descriptor
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

export function selectPointerMediaFallback(input: PointerFallbackInput): PointerFallbackCommand | null {
  if (input.event === 'wheel') {
    if (!Number.isFinite(input.deltaY) || input.deltaY === 0) return null;
    return {
      command: 'volumeBy',
      value: Math.max(-0.2, Math.min(0.2, -input.deltaY / 120 * 0.05)),
    };
  }
  if (input.event !== 'up' || input.button !== 0) return null;

  const descriptor = input.descriptor.toLowerCase();
  const words = descriptorWords(input.descriptor);
  const ratio = Math.max(0, Math.min(1, input.targetRatioX));
  const volume = /volume|audio-level|sound-level/.test(descriptor);
  const slider = words.some(word => SLIDER_WORD.test(word))
    && !words.some(word => SEEK_STEP_WORD.test(word));
  if (/\b(?:exit|leave)-full/.test(descriptor)) return { command: 'exitFullscreen' };
  if (/fullscreen|full-screen|\benter-full/.test(descriptor)) return { command: 'toggleFullscreen' };
  if (volume && slider) return { command: 'volumeBy', value: ratio - input.volume };
  if (!volume && slider && Number.isFinite(input.duration) && input.duration > 0) {
    return { command: 'seekBy', value: ratio * input.duration - input.currentTime };
  }
  if (/volume|speaker/.test(descriptor) || words.some(word => MUTE_WORD.test(word))) return { command: 'toggleMute' };
  if (input.targetIsVideo
      || /playback-surface|click-overlay/.test(descriptor)
      || words.some(word => PLAYBACK_WORD.test(word))) {
    return { command: 'playPause' };
  }
  return null;
}
