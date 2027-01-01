// @ts-check
import js from '@eslint/js';
import tseslint from 'typescript-eslint';

const AGENT_TABLES = { names: 'agent_grants|agent_tokens', module: 'src/modules/agents' };
const OAUTH_TABLES = { names: 'oauth_requests|oauth_codes', module: 'src/modules/oauth' };
const PUSH_TABLES = {
  names: 'push_subscriptions|push_outbox|notification_preferences|due_reminders_sent',
  module: 'src/modules/push',
};
const PASSKEY_TABLES = {
  // `passkeys` também é o nome do módulo e da rota: só conta depois da palavra do SQL.
  names: '(FROM|INTO|UPDATE|JOIN)\\s+passkeys|passkey_challenges',
  module: 'src/modules/passkeys',
};
const NO_RLS_TABLES = [AGENT_TABLES, OAUTH_TABLES, PUSH_TABLES, PASSKEY_TABLES];

/** Proíbe citar as tabelas em `src`, menos nos arquivos de `owners`. */
const onlyOwnersQuery = (owners, tables) => ({
  files: ['src/**/*.ts'],
  ignores: [...owners, 'src/jobs/cleanup.ts'],
  rules: {
    'no-restricted-syntax': [
      'error',
      ...tables.flatMap(({ names, module }) =>
        ['Literal[value', 'TemplateElement[value.raw'].map((node) => ({
          selector: `${node}=/\\b(${names})\\b/]`,
          message: `Tabela sem RLS: use as funções de ${module}.`,
        })),
      ),
    ],
  },
});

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
    // agente é conferido antes de haver usuário, BE-162) e src/modules/oauth/** (idem, BE-165)
    // e src/modules/push/** (a fila de notificações, BE-201) e src/modules/passkeys/** (quem entra ainda não
    // é um usuário, BE-203).
    // Todo o resto passa por withUserTx() (src/db/tx.ts).
    files: ['src/**/*.ts'],
    ignores: [
      'src/db/**',
      'src/modules/auth/**',
      'src/modules/email/**',
      'src/modules/agents/**',
      'src/modules/oauth/**',
      'src/modules/push/**',
      'src/modules/passkeys/**',
    ],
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
    // BE-219: cada processo do Vitest tem o próprio banco. O `inject` daria o endereço do modelo.
    files: ['test/**/*.ts'],
    ignores: ['test/helpers/worker-db.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'vitest',
              importNames: ['inject'],
              message: 'Use workerDb() de test/helpers/worker-db.ts (BE-219).',
            },
          ],
        },
      ],
    },
  },
  // Tabelas sem RLS: só o módulo de cada uma as consulta (BE-162, BE-165, BE-200, BE-203), e a limpeza diária, que roda
  // como dona do banco.
  onlyOwnersQuery(
    NO_RLS_TABLES.map((t) => `${t.module}/**`),
    NO_RLS_TABLES,
  ),
  ...NO_RLS_TABLES.map((own) => ({
    ...onlyOwnersQuery(
      [],
      NO_RLS_TABLES.filter((t) => t !== own),
    ),
    files: [`${own.module}/**/*.ts`],
  })),
);
