import tseslint from 'typescript-eslint';
import { fileURLToPath } from 'node:url';

export const lintContract = {
  ignores: ['**/node_modules/**', 'tests/fixtures/**'],
  scanFiles: ['bin/**/*.ts', 'lib/**/*.ts', 'tests/**/*.ts'],
  files: ['**/*.ts'],
  parserOptions: {
    ecmaVersion: 'latest',
    sourceType: 'module',
    project: ['./tsconfig.test.json', './tsconfig.eslint-declarations.json'],
    tsconfigRootDir: fileURLToPath(new URL('../..', import.meta.url))
  },
  linterOptions: {
    noInlineConfig: true
  },
  rules: {
    complexity: ['error', 15],
    'max-depth': ['error', 4],
    '@typescript-eslint/switch-exhaustiveness-check': ['error', { considerDefaultExhaustiveForUnions: false, requireDefaultForNonUnion: false }],
    '@typescript-eslint/no-misused-promises': 'error',
    '@typescript-eslint/await-thenable': 'error',
    '@typescript-eslint/require-await': 'error',
    '@typescript-eslint/no-floating-promises': 'error'
  }
};

export default tseslint.config(
  {
    ignores: lintContract.ignores
  },
  {
    files: lintContract.files,
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: lintContract.parserOptions
    },
    plugins: { '@typescript-eslint': tseslint.plugin },
    linterOptions: lintContract.linterOptions,
    rules: lintContract.rules
  }
);
