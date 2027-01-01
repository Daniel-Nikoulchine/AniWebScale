type InferenceInputPlan = 'tight-rgba' | 'planar';

export interface InferenceInputCaps {
  hasRunner: boolean;
  rgbaCapable: boolean;
}

export function planInferenceInput(caps: InferenceInputCaps): InferenceInputPlan {
  return caps.hasRunner && caps.rgbaCapable ? 'tight-rgba' : 'planar';
}
