import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const repoRoot = resolve(__dirname, '..');
const config = readFileSync(resolve(repoRoot, 'webpack.config.js'), 'utf8');

describe('runtime asset paths are pinned to webpack CopyPlugin entries', () => {
  it('the model assets the registry resolves are copied explicitly, not as a whole directory', () => {
    expect(config).toContain('modelCopyPatterns');
    expect(config).toContain('models/realesrgan/${file}');
    expect(config).not.toContain("{ from: 'models', to: 'models'");
  });
});
