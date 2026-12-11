// @ts-check
import eslint from '@eslint/js';
import prettier from 'eslint-config-prettier';
import tseslint from 'typescript-eslint';

/**
 * Clean Architecture layer rules. Dependencies only point inward:
 *   main → presentation → application → domain
 *   main → infrastructure → application/domain
 */
const layerRule = (/** @type {string[]} */ forbidden, /** @type {string} */ message) => ({
  'no-restricted-imports': [
    'error',
    { patterns: forbidden.map((layer) => ({ group: [`**/${layer}/**`, `../${layer}/*`], message })) },
  ],
});

export default tseslint.config(
  { ignores: ['dist/**', 'coverage/**', 'node_modules/**', '.data/**'] },

  eslint.configs.recommended,
  ...tseslint.configs.strictTypeChecked,
  ...tseslint.configs.stylisticTypeChecked,
  {
    languageOptions: {
      parserOptions: { project: ['./tsconfig.json'], tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      '@typescript-eslint/consistent-type-imports': ['error', { fixStyle: 'inline-type-imports' }],
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      '@typescript-eslint/restrict-template-expressions': ['error', { allowNumber: true }],
      '@typescript-eslint/switch-exhaustiveness-check': 'error',
      'no-console': 'error',
      eqeqeq: ['error', 'always'],
    },
  },

  // --- Architecture boundaries ---------------------------------------------------
  {
    files: ['src/domain/**/*.ts'],
    rules: layerRule(
      ['application', 'infrastructure', 'presentation', 'main'],
      'domain depends on no other layer.',
    ),
  },
  {
    files: ['src/application/**/*.ts'],
    rules: layerRule(
      ['infrastructure', 'presentation', 'main'],
      'application depends only on domain and its ports.',
    ),
  },
  {
    files: ['src/presentation/**/*.ts'],
    rules: layerRule(['infrastructure', 'main'], 'presentation talks to application, not to infrastructure.'),
  },
  {
    files: ['src/infrastructure/**/*.ts'],
    rules: layerRule(
      ['presentation', 'main'],
      'infrastructure implements ports; it does not know the delivery layer.',
    ),
  },

  // --- Reasoned exceptions ---------------------------------------------------------
  { files: ['src/main/**/*.ts', 'scripts/**/*.ts'], rules: { 'no-console': 'off' } },
  {
    files: ['test/**/*.ts'],
    rules: {
      '@typescript-eslint/no-non-null-assertion': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-argument': 'off',
      '@typescript-eslint/no-unsafe-call': 'off',
      '@typescript-eslint/no-unsafe-return': 'off',
    },
  },
  { files: ['**/*.mjs'], ...tseslint.configs.disableTypeChecked },

  prettier,
);
