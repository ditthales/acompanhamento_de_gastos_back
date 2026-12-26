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
    files: ['**/*.js', '**/*.mjs'],
    ...tseslint.configs.disableTypeChecked,
  },
  {
    // Scripts de produção: rodam direto no Node.
    files: ['deploy/**/*.mjs'],
    languageOptions: {
      globals: {
        Buffer: 'readonly',
        URL: 'readonly',
        console: 'readonly',
        fetch: 'readonly',
        process: 'readonly',
      },
    },
  },
  {
    // BE-004: o pool e withAnonTx() só podem ser usados dentro de src/db/**, src/modules/auth/** e
    // src/modules/email/** (a fila de e-mails não tem usuário, BE-146) e src/modules/agents/** (o token do
    // agente é conferido antes de haver usuário, BE-162).
    // Todo o resto passa por withUserTx() (src/db/tx.ts).
    files: ['src/**/*.ts'],
    ignores: ['src/db/**', 'src/modules/auth/**', 'src/modules/email/**', 'src/modules/agents/**'],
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
            {
              regex: '(^|/)db/tx(\\.js|\\.ts)?$',
              importNames: ['withAnonTx'],
              message:
                'withAnonTx() é só para as rotas de autenticação (src/modules/auth/**). Use withUserTx() (BE-004).',
            },
          ],
        },
      ],
    },
  },
  {
    // BE-162: agent_grants não tem RLS, então só src/modules/agents/** a consulta (e a limpeza diária,
    // que roda como dona do banco).
    files: ['src/**/*.ts'],
    ignores: ['src/modules/agents/**', 'src/jobs/cleanup.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        ...[
          'Literal[value=/\\bagent_grants\\b/]',
          'TemplateElement[value.raw=/\\bagent_grants\\b/]',
        ].map((selector) => ({
          selector,
          message: 'agent_grants não tem RLS: use as funções de src/modules/agents (BE-162).',
        })),
      ],
    },
  },
);
