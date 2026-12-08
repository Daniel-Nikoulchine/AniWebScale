import { defineConfig } from 'vitest/config';
import { GENERATED_ALIASES } from './scripts/webpack-aliases.cjs';

const jsdomTests = [
  'tests/diagnostics.test.ts',
  'tests/enhancement-controls.test.ts',
  'tests/fullscreen-bridge.test.ts',
  'tests/fullscreen-layout-manager-document.test.ts',
  'tests/settings-controller.test.ts',
  'tests/temporary-player-surface.test.ts',
  'tests/video-manager-replacement.test.ts',
];
const jsdomExcludes = jsdomTests.map((file) => `**/${file.split('/').pop()}`);

export default defineConfig({
  resolve: {
    alias: { ...GENERATED_ALIASES },
  },
  test: {
    coverage: {
      provider: 'v8',
      include: ['src/shared/**/*.ts'],
      reporter: ['text', 'lcov'],
    },
    benchmark: {
      include: ['bench/*.bench.ts'],
    },
    projects: [
      {
        extends: true,
        test: {
          name: 'jsdom',
          environment: 'jsdom',
          include: jsdomTests,
          restoreMocks: true,
          benchmark: {
            exclude: ['**/*.bench.ts'],
          },
        },
      },
      {
        extends: true,
        test: {
          name: 'node',
          environment: 'node',
          include: ['tests/**/*.test.ts'],
          exclude: jsdomExcludes,
          restoreMocks: true,
        },
      },
    ],
  },
  define: {
    __ANIME4K_E2E__: JSON.stringify(process.env.VITEST_E2E !== 'false'),
  },
});
