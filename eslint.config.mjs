import js from '@eslint/js';
import globals from 'globals';
import ts from 'typescript-eslint';

export default ts.config(
  { ignores: ['**/dist/**', '**/node_modules/**', '.tools/**', 'storage*/**', 'coverage/**'] },
  js.configs.recommended, ...ts.configs.recommended,
  { languageOptions: { globals: { ...globals.node } }, rules: {
    '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' }], '@typescript-eslint/no-explicit-any': 'error', eqeqeq: ['error', 'always'], 'no-console': 'off',
    // SQL lives in repositories and query files, and is always parameterized. ORMs and query builders are not allowed.
    'no-restricted-imports': ['error', { paths: ['prisma', '@prisma/client', 'typeorm', 'sequelize', 'drizzle-orm', 'knex', 'kysely'] }],
  } },
  { files: ['**/*.{js,cjs}'], languageOptions: { sourceType: 'commonjs', globals: { ...globals.node, ...globals.jest } }, rules: { '@typescript-eslint/no-require-imports': 'off' } },
  { files: ['src/**/filters/*.ts', 'src/common/utils/*.ts', 'src/modules/documents/*.ts', 'src/storage/*.ts', 'src/mail/*.ts', 'src/config/app-config.ts'], rules: { 'no-control-regex': 'off' } },
);
