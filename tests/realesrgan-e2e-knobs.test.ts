import { describe, expect, it } from 'vitest';
import {
  E2E_KNOBS,
  knobStorageFromBridge,
} from '../src/shared/realesrgan-e2e-knobs.js';

import type { E2eKnob } from '../src/shared/realesrgan-e2e-knobs.js';

const byEnv: Record<string, E2eKnob> = Object.fromEntries(E2E_KNOBS.map(knob => [knob.env, knob]));

describe('knob registry shape', () => {
  it('covers every known knob exactly once per hop name', () => {
    const envs = E2E_KNOBS.map(knob => knob.env);
    expect(new Set(envs).size).toBe(envs.length);
    const bridges = E2E_KNOBS.map(knob => knob.bridge).filter(bridge => bridge !== null);
    expect(new Set(bridges).size).toBe(bridges.length);
    const storages = E2E_KNOBS.map(knob => knob.storage).filter(storage => storage !== null);
    expect(new Set(storages).size).toBe(storages.length);
  });

  it('has no precision knob: it is device/EP-auto now', () => {
    expect(byEnv['E2E_PRECISION']).toBeUndefined();
    expect(E2E_KNOBS.some(knob => knob.bridge === 'precision' || knob.storage === 'precision')).toBe(false);
  });
});

describe('knobStorageFromBridge', () => {
  it('flags: true maps to a storage patch, false and undefined map to null', () => {
    expect(knobStorageFromBridge(byEnv['E2E_VULKAN_SRVGG']!, true)).toEqual({ vulkanSrvgg: true });
    expect(knobStorageFromBridge(byEnv['E2E_FORCE_WGPU']!, true)).toEqual({ e2eForceWgpu: true });
    expect(knobStorageFromBridge(byEnv['E2E_VULKAN_SRVGG']!, false)).toBeNull();
    expect(knobStorageFromBridge(byEnv['E2E_FORCE_WGPU']!, undefined)).toBeNull();
    expect(knobStorageFromBridge(byEnv['E2E_FORCE_OVERLOAD']!, true)).toBeNull();
  });

  it('backend: values pass through unchanged', () => {
    expect(knobStorageFromBridge(byEnv['E2E_BACKEND']!, 'native')).toEqual({ backend: 'native' });
    expect(knobStorageFromBridge(byEnv['E2E_BACKEND']!, 'webgpu')).toEqual({ backend: 'webgpu' });
    expect(knobStorageFromBridge(byEnv['E2E_BACKEND']!, undefined)).toBeNull();
  });

  it('capHeight: numbers pass through unchanged', () => {
    expect(knobStorageFromBridge(byEnv['E2E_CAP_HEIGHT']!, 2160)).toEqual({ realesrganCapHeight: 2160 });
    expect(knobStorageFromBridge(byEnv['E2E_CAP_HEIGHT']!, 720)).toEqual({ realesrganCapHeight: 720 });
    expect(knobStorageFromBridge(byEnv['E2E_CAP_HEIGHT']!, 432)).toEqual({ realesrganCapHeight: 432 });
    expect(knobStorageFromBridge(byEnv['E2E_CAP_HEIGHT']!, 360)).toEqual({ realesrganCapHeight: 360 });
    expect(knobStorageFromBridge(byEnv['E2E_CAP_HEIGHT']!, undefined)).toBeNull();
  });
});
