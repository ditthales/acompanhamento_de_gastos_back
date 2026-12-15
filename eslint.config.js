// @ts-check
import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['dist/', 'coverage/', 'node_modules/', 'migrations/'] },
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        projectService: { allowDefaultProject: ['eslint.config.js'] },
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  {
    files: ['**/*.js'],
    ...tseslint.configs.disableTypeChecked,
  },
  {
    // BE-004: o pool só pode ser usado dentro de src/db/** e src/modules/auth/**.
    // Todo o resto passa por withUserTx() (src/db/tx.ts).
    files: ['src/**/*.ts'],
    ignores: ['src/db/**', 'src/modules/auth/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              regex: '(^|/)db/pool(\\.js|\\.ts)?$',
              message:
                'Use withUserTx() de src/db/tx.ts. O pool só pode ser importado em src/db/** e src/modules/auth/** (BE-004).',
            },
          ],
        },
      ],
    },
  },
);
