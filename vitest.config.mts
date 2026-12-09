import { defineConfig } from 'vitest/config';
import { GENERATED_ALIASES } from './scripts/webpack-aliases.cjs';

export default defineConfig({
  resolve: {
    alias: { ...GENERATED_ALIASES },
  },
  test: {
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['**/*.d.ts', 'src/shared/generated-*.ts'],
      reporter: ['text', 'lcov'],
      thresholds: {
        lines: 60,
        branches: 58,
        functions: 62,
        statements: 58,
        'src/shared/**': {
          lines: 76,
          branches: 76,
          functions: 87,
          statements: 74,
        },
        'src/core/**': {
          lines: 71,
          branches: 62,
          functions: 70,
          statements: 68,
        },
      },
    },
    benchmark: {
      include: ['bench/*.bench.ts'],
    },
    projects: [
      {
        extends: true,
        test: {
          name: 'node',
          environment: 'node',
          include: ['tests/**/*.test.ts'],
          restoreMocks: true,
        },
      },
    ],
  },
  define: {
    __ANIME4K_E2E__: JSON.stringify(process.env.VITEST_E2E !== 'false'),
  },
});
