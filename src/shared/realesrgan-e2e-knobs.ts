export interface E2eKnob {
  env: string;
  query: string;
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
  { env: 'E2E_BACKEND', query: 'backend', bridge: 'backend', storage: 'backend', kind: 'backend' },
  { env: 'E2E_CAP_HEIGHT', query: 'cap', bridge: 'realesrganCapHeight', storage: 'realesrganCapHeight', kind: 'capHeight' },
  { env: 'E2E_VULKAN_SRVGG', query: 'srvggVulkan', bridge: 'vulkanSrvgg', storage: 'vulkanSrvgg', kind: 'flag' },
  { env: 'E2E_FORCE_WORKER', query: 'forceWorker', bridge: 'forceWorker', storage: 'e2eForceWorker', kind: 'flag' },
  { env: 'E2E_MODEL_FILE', query: 'modelFile', bridge: 'modelFile', storage: 'e2eModelFile', kind: 'string' },
  { env: 'E2E_FORCE_OVERLOAD', query: 'forceOverload', bridge: null, storage: null, kind: 'flag' },
];

export function knobQueryFromEnv(knob: E2eKnob, envValue: string | null | undefined): string | undefined {
  if (envValue === undefined || envValue === null || envValue === '') return undefined;
  if (knob.kind === 'flag') return envValue === '1' ? '1' : undefined;
  return envValue;
}

export function knobBridgeFromQuery(
  knob: E2eKnob,
  queryValue: string | null | undefined,
): string | number | boolean | undefined {
  if (queryValue === undefined || queryValue === null || queryValue === '') return undefined;
  if (knob.kind === 'flag') return queryValue === '1' ? true : undefined;
  if (knob.kind === 'backend') return queryValue === 'native' ? 'native' : queryValue === 'webgpu' ? 'webgpu' : undefined;
  if (knob.kind === 'capHeight') {
    const height = Number(queryValue);
    return height === 360 || height === 405 || height === 432 || height === 480 ? height : undefined;
  }
  return queryValue;
}

export function knobStorageFromBridge(knob: E2eKnob, bridgeValue: unknown): Record<string, unknown> | null {
  if (!knob.storage || bridgeValue === undefined) return null;
  if (knob.kind === 'flag') return bridgeValue === true ? { [knob.storage]: true } : null;
  return { [knob.storage]: bridgeValue };
}

export function e2eKnobQueryKeys(): string[] {
  return E2E_KNOBS.map(knob => knob.query);
}
