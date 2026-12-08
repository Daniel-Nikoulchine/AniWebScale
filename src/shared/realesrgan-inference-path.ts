
export type InferenceInputPlan = 'tight-rgba' | 'worker-rgba' | 'planar';

export interface InferenceInputCaps {
  hasRunner: boolean;
  hasModelUrl: boolean;
  rgbaCapable: boolean;
  workerRgba: boolean;
  readbackRgba8: boolean;
  primed: boolean;
}

export function planInferenceInput(caps: InferenceInputCaps): InferenceInputPlan {
  if (caps.hasRunner && caps.hasModelUrl && caps.workerRgba) return 'worker-rgba';
  return caps.hasRunner && caps.hasModelUrl && caps.rgbaCapable
    && caps.readbackRgba8 && caps.primed
    ? 'tight-rgba'
    : 'planar';
}

export type RunnerPath =
  | { kind: 'runner-rgba'; modelUrl: string; rgba: Uint8Array }
  | { kind: 'worker-rgba'; modelUrl: string; rgba: Uint8Array }
  | { kind: 'runner-planar'; modelUrl: string; planar: Float32Array }
  | { kind: 'session'; planar: Float32Array }
  | { kind: 'none'; hasRunnerBinding: boolean };

export interface RunnerPathState {
  runner: unknown;
  modelUrl: string | null;
  rgba: Uint8Array | null;
  planar: Float32Array | null;
  workerRgba?: boolean;
}

export function selectRunnerPath(state: RunnerPathState): RunnerPath {
  if (state.runner !== null && state.modelUrl !== null) {
    const modelUrl = state.modelUrl;
    if (state.rgba && state.workerRgba) return { kind: 'worker-rgba', modelUrl, rgba: state.rgba };
    if (state.rgba) return { kind: 'runner-rgba', modelUrl, rgba: state.rgba };
    if (state.planar) return { kind: 'runner-planar', modelUrl, planar: state.planar };
    return { kind: 'none', hasRunnerBinding: true };
  }
  if (state.planar) return { kind: 'session', planar: state.planar };
  return { kind: 'none', hasRunnerBinding: false };
}
