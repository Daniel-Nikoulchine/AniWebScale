export interface E2eKnob {
  env: string;
  bridge: string | null;
  storage: string | null;
  kind: 'flag' | 'backend' | 'capHeight' | 'string';
}

export const E2E_BRIDGE_ACTIONS = {
  CONFIGURE: 'configure',
  CONFIGURE_REALESRGAN: 'configure-realesrgan',
  GET_LOGS: 'get-logs',
  FORCE_OVERLOAD: 'force-overload',
  GET_STATS: 'get-stats',
} as const;

export const E2E_BRIDGE_MESSAGE = {
  COMMAND: 'anime4k-e2e-command',
  RESPONSE: 'anime4k-e2e-response',
  LOG: 'anime4k-e2e-log',
} as const;

export const E2E_KNOBS: ReadonlyArray<E2eKnob> = [
  { env: 'E2E_BACKEND', bridge: 'backend', storage: 'backend', kind: 'backend' },
  { env: 'E2E_CAP_HEIGHT', bridge: 'realesrganCapHeight', storage: 'realesrganCapHeight', kind: 'capHeight' },
  { env: 'E2E_VULKAN_SRVGG', bridge: 'vulkanSrvgg', storage: 'vulkanSrvgg', kind: 'flag' },
  { env: 'E2E_FORCE_WGPU', bridge: 'forceWgpu', storage: 'e2eForceWgpu', kind: 'flag' },
  { env: 'E2E_FORCE_OVERLOAD', bridge: null, storage: null, kind: 'flag' },
];

export function knobStorageFromBridge(knob: E2eKnob, bridgeValue: unknown): Record<string, unknown> | null {
  if (!knob.storage || bridgeValue === undefined) return null;
  if (knob.kind === 'flag') return bridgeValue === true ? { [knob.storage]: true } : null;
  return { [knob.storage]: bridgeValue };
}
