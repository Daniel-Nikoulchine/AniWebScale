type InferenceInputPlan = 'tight-rgba' | 'planar';

export interface InferenceInputCaps {
  hasRunner: boolean;
  rgbaCapable: boolean;
  primed: boolean;
}

export function planInferenceInput(caps: InferenceInputCaps): InferenceInputPlan {
  return caps.hasRunner && caps.rgbaCapable && caps.primed ? 'tight-rgba' : 'planar';
}
