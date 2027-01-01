type InferenceInputPlan = 'tight-rgba' | 'planar';

export interface InferenceInputCaps {
  hasRunner: boolean;
  rgbaCapable: boolean;
  primed: boolean;
}

export function planInferenceInput(caps: InferenceInputCaps): InferenceInputPlan {
  return caps.hasRunner && caps.rgbaCapable && caps.primed ? 'tight-rgba' : 'planar';
}

type RunnerPath =
  | { kind: 'runner-rgba'; rgba: Uint8Array }
  | { kind: 'runner-planar'; planar: Float32Array }
  | { kind: 'none' };

interface RunnerPathState {
  runner: unknown;
  rgba: Uint8Array | null;
  planar: Float32Array | null;
}

export function selectRunnerPath(state: RunnerPathState): RunnerPath {
  if (state.runner === null) return { kind: 'none' };
  if (state.rgba) return { kind: 'runner-rgba', rgba: state.rgba };
  if (state.planar) return { kind: 'runner-planar', planar: state.planar };
  return { kind: 'none' };
}
