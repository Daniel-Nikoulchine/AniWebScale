import { describe, expect, it } from 'vitest';
import { ENHANCEMENT_MODES } from '../src/shared/presets';
import { MODE_PRESENTATIONS } from '../src/ui/mode-select';

describe('enhancement mode descriptions', () => {
  it('gives every selectable mode a presentation', () => {
    expect(Object.keys(MODE_PRESENTATIONS)).toEqual(ENHANCEMENT_MODES);
  });
});
