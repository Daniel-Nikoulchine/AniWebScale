import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

const browserGlobals = {
  ...globals.browser,
  ...globals.webextensions,
};
const nodeGlobals = {
  ...globals.node,
};
const typeCheckedRules = Object.assign({}, ...tseslint.configs.recommendedTypeChecked.map(config => config.rules ?? {}));
const typeCheckedOff = Object.fromEntries(Object.keys(typeCheckedRules).map(rule => [rule, 'off']));

const sharedGlobals = {
  ...globals.browser,
  ...globals.node,
  ...globals.webextensions,
};

export default [
  {
    ignores: [
      '.generated/**',
      'coverage/**',
      '.tmp/**',
      'artifacts/**',
      'dist-*/**',
      'native/**',
      'node_modules/**',
      'public/**',
      'website/.wrangler/**',
      'website/artifacts/**',
      'website/node_modules/**',
      'website/public/**',
      'website/worker-configuration.d.ts',
    ],
  },
  {
    files: ['**/*.{js,mjs,cjs}'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: sharedGlobals,
    },
    rules: {
      ...js.configs.recommended.rules,
      'no-console': 'off',
      'no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
    },
  },
  {
    files: ['scripts/**/*.{js,mjs,cjs}', 'tests/**/*.{js,mjs,cjs}', 'bench/**/*.{js,mjs,cjs}', 'website/scripts/**/*.{js,mjs}'],
    languageOptions: {
      globals: nodeGlobals,
    },
  },
  {
    files: ['website/client/**/*.{js,mjs}'],
    languageOptions: {
      globals: browserGlobals,
    },
  },
  {
    files: ['**/*.cjs', 'webpack.config.js'],
    languageOptions: {
      sourceType: 'commonjs',
    },
  },
  {
    files: ['**/*.ts'],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: {
        projectService: false,
        project: ['./tsconfig.json', './tsconfig.test.json', './tsconfig.shared.json', './tsconfig.bench.json'],
        tsconfigRootDir: import.meta.dirname,
      },
      globals: sharedGlobals,
    },
    plugins: {
      '@typescript-eslint': tseslint.plugin,
    },
    rules: {
      ...js.configs.recommended.rules,
      ...typeCheckedRules,
      'no-console': 'error',
      'no-undef': 'off',
      'no-unused-vars': 'off',
      '@typescript-eslint/no-floating-promises': ['error', { ignoreIIFE: true, ignoreVoid: true }],
      '@typescript-eslint/no-misused-promises': ['error', { checksVoidReturn: false }],
      '@typescript-eslint/no-unused-vars': ['error', {
        argsIgnorePattern: '^_',
        varsIgnorePattern: '^_',
      }],
      '@typescript-eslint/unbound-method': 'error',
    },
  },
  {
    files: ['src/utils/logger.ts'],
    rules: {
      'no-console': 'off',
    },
  },
  {
    files: ['src/worker/**/*.ts'],
    rules: {
      'no-console': 'off',
    },
  },
  {
    files: ['tests/bench/**/*.ts'],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: {
        projectService: false,
      },
      globals: { ...browserGlobals, ...nodeGlobals },
    },
    plugins: {
      '@typescript-eslint': tseslint.plugin,
    },
    rules: {
      ...js.configs.recommended.rules,
      'no-undef': 'off',
      'no-unused-vars': 'off',
      '@typescript-eslint/no-floating-promises': 'off',
      '@typescript-eslint/no-misused-promises': 'off',
      '@typescript-eslint/unbound-method': 'off',
      '@typescript-eslint/no-unused-vars': ['error', {
        argsIgnorePattern: '^_',
        varsIgnorePattern: '^_',
      }],
    },
  },
  {
    files: ['tests/**/*.ts'],
    rules: {
      ...typeCheckedOff,
      'no-console': 'off',
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': ['error', { checksVoidReturn: false }],
      '@typescript-eslint/unbound-method': 'off',
    },
  },
  {
    files: ['bench/**/*.ts'],
    rules: {
      ...typeCheckedOff,
      'no-console': 'off',
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': ['error', { checksVoidReturn: false }],
    },
  },
  {
    files: ['tests/e2e/**/*.ts'],
    rules: {
      'no-empty-pattern': 'off',
    },
  },
];
