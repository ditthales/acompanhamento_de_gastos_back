# Acompanhamento de gastos · API

Backend do app de acompanhamento de gastos: Node.js + TypeScript, Fastify, Zod e PostgreSQL 16.

A especificação completa (endpoints, regras e modelagem do banco) está no repositório de
documentação [`acompanhamento_de_gastos`](https://github.com/ditthales/acompanhamento_de_gastos),
em `backend/` e `modelagem_banco_de_dados.md`. Cada issue deste repositório aponta para a seção
correspondente.

## Requisitos

- Node.js 26 (`nvm use` lê o `.nvmrc`)
- Docker (para o PostgreSQL de desenvolvimento e para os testes)

## Rodando

### Tudo no Docker

```sh
docker compose up --build
```

Sobe o PostgreSQL 16 (com os papéis `app_owner` e `app_user` criados por `docker/init.sql`),
roda as migrações e inicia a API em `http://localhost:3000`. Para apagar o banco e começar do
zero: `docker compose down -v`.

### API local, banco no Docker

```sh
cp .env.example .env
docker compose up -d db
npm install
npm run migrate:up
npm run dev          # recarrega a cada alteração
```

A API valida as variáveis de ambiente no boot e não sobe se faltar alguma: a mensagem lista
todas as que estão faltando ou inválidas. Veja `.env.example` para a lista completa.

## Scripts

| Script                                | O que faz                                                  |
| ------------------------------------- | ---------------------------------------------------------- |
| `npm run dev`                         | API com reload (`tsx watch`), lendo `.env` se existir      |
| `npm run build` / `npm start`         | Compila para `dist/` e roda a versão compilada             |
| `npm run lint`                        | ESLint + Prettier                                          |
| `npm run typecheck`                   | `tsc --noEmit`                                             |
| `npm test`                            | Vitest contra um PostgreSQL 16 real (Testcontainers)       |
| `npm run migrate:up` / `migrate:down` | Migrações em `migrations/` usando `MIGRATION_DATABASE_URL` |
| `npm run db:seed`                     | Dados de exemplo para desenvolvimento (depois do BE-003)   |
| `npm run openapi`                     | Gera `openapi.json` a partir das rotas (não usa o banco)   |
| `npm run openapi:lint`                | Valida o `openapi.json` como OpenAPI 3.1 (Redocly)         |

## Documentação da API (OpenAPI)

Com `DOCS_ENABLED=true` (padrão fora de produção), a API serve a UI em
`http://localhost:3000/docs` e o contrato em `http://localhost:3000/docs/openapi.json`. O
contrato é gerado dos schemas Zod das rotas, nunca escrito à mão: o CI gera o `openapi.json`,
valida como OpenAPI 3.1 e publica como artefato `openapi`, de onde o frontend gera os tipos.

Toda rota declara `schema.summary` (em português), `schema.tags` (o módulo, ver
`OPENAPI_TAGS` em `src/plugins/openapi.ts`) e `schema.response` para os status de sucesso, com
exemplos via `.meta({ examples: [...] })`. Erros usam `errorResponses(400, 404, …)` de
`src/lib/schemas.ts`. Schemas compartilhados levam `.meta({ id: 'Account' })` para virar `$ref`
em `components.schemas`. Rotas públicas (`config: { public: true }`) saem sem cadeado
automaticamente. `test/openapi.test.ts` falha se alguma rota registrada ficar fora do contrato
ou sem `summary`/`tags`.

## Testes

`npm test` sobe **um** container `postgres:16` por execução, cria os papéis, roda as migrações e
executa os testes contra ele. Só precisa do Docker rodando. Helpers em `test/helpers/`:

- `db.ts`: `resetDb()` (esvazia todas as tabelas; use em `beforeEach`) e `asOwner(sql)`
  (consultas de preparação, ignoram RLS).
- `app.ts`: `buildTestApp()` (app pronta para `app.inject()`) e `login(user)` (cabeçalho
  `Authorization` com access token válido).
- `factories.ts`: fábricas de dados, preenchidas pelas próximas issues.

## Estrutura

```
src/
  app.ts            buildApp(config): cria o Fastify, registra plugins e rotas (sem listen)
  server.ts         sobe o servidor e trata SIGTERM/SIGINT
  config.ts         variáveis de ambiente validadas com Zod
  db/               pool, withUserTx() e tradução de erros do PostgreSQL
  plugins/          auth, workspace, errors, request-id, rate-limit, openapi
  modules/<nome>/   routes.ts · schemas.ts · service.ts · repository.ts
  lib/              dinheiro (centavos) e datas
migrations/         SQL versionado (node-pg-migrate)
test/               testes de integração e helpers
```

Regra de lint: o pool (`src/db/pool.ts`) só pode ser importado em `src/db/**` e
`src/modules/auth/**`. O resto do código usa `withUserTx()`, que abre a transação com
`SET LOCAL app.user_id` para o RLS funcionar.
