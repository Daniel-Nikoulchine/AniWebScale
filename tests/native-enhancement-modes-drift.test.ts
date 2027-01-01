import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PRESET_GRAPH_IDS } from '../src/shared/generated-preset-graph';

const readNative = (path: string): string =>
  readFileSync(new URL(`../native/${path}`, import.meta.url), 'utf8');

const nativeModes = ['OFF', ...PRESET_GRAPH_IDS];

describe('native enhancement mode drift', () => {
  it('lists every Anime4K mode the extension can request', () => {
    const declaration = readNative('include/anime4k/enhancement_modes.hpp')
      .match(/kEnhancementModes\{([^}]*)\}/)?.[1] ?? '';
    const modes = [...declaration.matchAll(/"([A-Z_]+)"/g)].map(match => match[1]);
    expect(modes.sort()).toEqual([...nativeModes].sort());
  });

  it('ships a generated preset for every listed mode and quality', () => {
    const manifest = JSON.parse(readNative('generated-models/manifest.json')) as { presets: { id: string }[] };
    const ids = new Set(manifest.presets.map(preset => preset.id));
    for (const mode of nativeModes.filter(candidate => candidate !== 'OFF')) {
      for (const quality of ['M', 'VL', 'UL']) expect(ids).toContain(`${mode}_${quality}`);
    }
  });

  it('validates and advertises the shared list', () => {
    expect(readNative('src/common/protocol.cpp')).toContain('is_enhancement_mode(*mode)');
    expect(readNative('src/renderer/main.cpp')).toContain('protocol::kEnhancementModes');
  });
});
