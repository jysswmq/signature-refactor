import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

const sharedRules = {
  ...js.configs.recommended.rules,
  'no-unused-vars': [
    'error',
    {
      args: 'after-used',
      argsIgnorePattern: '^_',
      varsIgnorePattern: '^_',
      caughtErrors: 'none',
      ignoreRestSiblings: true,
    },
  ],
  'no-empty': ['error', { allowEmptyCatch: true }],
  'no-control-regex': 'off',
};

export default [
  {
    ignores: [
      'dist/**',
      'media/panel.js',
      'node_modules/**',
      '.preview/**',
      'test/.tmp/**',
      'test/fixtures/**',
    ],
  },
  {
    files: ['src/**/*.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: { ...globals.node, ...globals.browser },
    },
    rules: sharedRules,
  },
  {
    files: ['src/core/**/*.js', 'src/host/**/*.js', 'src/extension.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: { ...globals.node },
      parser: tseslint.parser,
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    plugins: {
      '@typescript-eslint': tseslint.plugin,
    },
    rules: {
      ...sharedRules,
      '@typescript-eslint/no-floating-promises': 'error',
    },
  },
  {
    files: ['src/webview/client/**/*.js'],
    languageOptions: {
      globals: { ...globals.browser },
    },
  },
  {
    files: ['scripts/**/*.mjs', 'test/**/*.js', '*.mjs'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: { ...globals.node },
    },
    rules: sharedRules,
  },
];
