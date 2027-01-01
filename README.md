# Tudo Acertado · API

Backend do Tudo Acertado, app de controle de gastos: Node.js + TypeScript, Fastify, Zod e
PostgreSQL 16.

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

| Script                                | O que faz                                                               |
| ------------------------------------- | ----------------------------------------------------------------------- |
| `npm run dev`                         | API com reload (`tsx watch`), lendo `.env` se existir                   |
| `npm run build` / `npm start`         | Compila para `dist/` e roda a versão compilada                          |
| `npm run lint`                        | ESLint + Prettier                                                       |
| `npm run typecheck`                   | `tsc --noEmit`                                                          |
| `npm test`                            | Vitest contra um PostgreSQL 16 real (Testcontainers)                    |
| `npm run migrate:up` / `migrate:down` | Migrações em `migrations/` usando `MIGRATION_DATABASE_URL`              |
| `npm run invite`                      | Cria um convite de cadastro e mostra o link (BE-145)                    |
| `npm run restore-user`                | Desfaz a exclusão de uma conta, até 30 dias depois (BE-150)             |
| `npm run cleanup`                     | Limpeza diária; com `-- --dry-run`, só mostra (BE-151)                  |
| `npm run demo -- <comando>`           | Conta de demonstração: `create`, `reset`, `password`, `remove` (BE-192) |
| `npm run db:seed`                     | Dados de exemplo: cria a conta de demonstração, ou a refaz (BE-192)     |
| `npm run openapi`                     | Gera `openapi.json` a partir das rotas (não usa o banco)                |
| `npm run openapi:lint`                | Valida o `openapi.json` como OpenAPI 3.1 (Redocly)                      |

## Documentação da API (OpenAPI)

Com `DOCS_ENABLED=true` (padrão fora de produção), a API serve a UI em
`http://localhost:3000/docs` e o contrato em `http://localhost:3000/docs/openapi.json`. O
contrato é gerado dos schemas Zod das rotas, nunca escrito à mão: o CI gera o `openapi.json`,
valida como OpenAPI 3.1 e publica como artefato `openapi`, de onde o frontend gera os tipos.

Toda rota declara `schema.summary` (em português), `schema.tags` (o módulo, ver
`OPENAPI_TAGS` em `src/plugins/openapi.ts`) e `schema.response` para os status de sucesso, com
exemplos via `.meta({ examples: [...] })`. Erros usam `errorResponses(400, 404, …)` de
`src/lib/schemas.ts`, que apontam para `components.schemas.ErrorResponse`; o `error.code` dele é
um `enum` com o catálogo de `MESSAGES` (`src/lib/errors.ts`), e `ApiError` só aceita códigos
desse catálogo. Código novo entra em `MESSAGES` e aparece no contrato sozinho. Schemas compartilhados levam `.meta({ id: 'Account' })` para virar `$ref`
em `components.schemas`. Rotas públicas (`config: { public: true }`) saem sem cadeado
automaticamente. `test/openapi.test.ts` falha se alguma rota registrada ficar fora do contrato
ou sem `summary`/`tags`, ou se uma rota de `/v1` não declarar respostas de erro com
`ErrorResponse`.

## Operação e segurança (BE-010)

- **Request id**: toda resposta traz `X-Request-Id`. Se a requisição mandar um (até 64
  caracteres `[A-Za-z0-9-_]`), ele é reaproveitado; senão a API gera um ULID. O mesmo valor sai
  em `request_id` nos erros e em `reqId` nos logs.
- **Logs** em JSON (pino), uma linha `request completed` por requisição com `route`, `status`,
  `ms`, `reqId` e `user_id`. Nunca vão para o log: corpo de requisição ou resposta (senhas e
  valores financeiros), `Authorization`, cookies, query string (a busca `?q=` traz descrições) e os
  valores que o PostgreSQL põe nos erros (`logError` em `src/lib/logging.ts`). Em desenvolvimento,
  num terminal, `npm run dev` usa o `pino-pretty`. Em produção ficam 14 dias, e o
  [`logs.sh`](deploy/README.md#5-monitoramento-e-logs-be-144) acha uma requisição pelo id.
- **Erros do navegador** (BE-144): `POST /v1/client-errors`, público, vai só para o log, em `warn`.
  Responde sempre `204`, mesmo quando descarta (corpo acima de 8 KB, inválido, ou mais de 10 por
  minuto por IP). E-mail, token, valor em reais e query string que vierem no texto são trocados
  (`src/lib/scrub.ts`).
- **Isolamento entre espaços (RLS)**: cada política compara `workspace_id` com `my_workspaces()`, a lista
  de espaços do usuário, calculada uma vez por consulta (BE-160). Tabela nova usa a mesma forma: um
  teste cobra. O JIT do PostgreSQL fica desligado nas conexões da API (`src/db/pool.ts`), porque
  compilar as consultas levava mais tempo que rodá-las.
- **Vários espaços** (BE-180): `POST /v1/workspaces` cria outro, com a pessoa "eu" e as categorias padrão, e
  `default_workspace_id` em `PATCH /v1/me` diz qual abre primeiro. `DELETE {ws}` arquiva, e daí em diante
  `withWorkspace` só aceita `GET`: o resto dá `409 WORKSPACE_ARCHIVED`, a menos que a rota declare
  `config.allowArchived`. Rota de escrita nova em `{ws}` documenta o `409`: um teste cobra.
- **Membros** (BE-181): `{ws}/members` lista, muda o papel e remove, e qualquer um pode sair. Sempre sobra
  um dono (`409 LAST_OWNER`): as mudanças de dono travam a linha do espaço e conferem de novo o papel de
  quem pede. Remover apaga os acessos de agentes da pessoa e a ligação dela com `people`; o que ela lançou
  fica. Rota de escrita nova em `{ws}/members` declara `config.demo`.
- **Convites** (BE-182, D-037): `POST {ws}/invitations` manda um link por e-mail, com o acesso (`editor`,
  `viewer` ou `person`). Uso único, 7 dias, preso ao e-mail; o banco só guarda o hash, e a URL do log sai
  sem o token. Quem aceita ainda não é membro: `accept_invitation()` (`SECURITY DEFINER`) grava por ele. Em
  `person`, só preenche `people.linked_user_id`, sem criar membro: o RLS continua escondendo tudo, e a
  pessoa aparece em `guests` de `GET {ws}/members`. O token também serve de `invite_code` no cadastro.
- **O que eu devo** (BE-183, D-038): `GET /v1/debts` e `/v1/debts/{personId}` mostram a quem está ligado a
  um cadastro a própria conta, com o sinal dela. Só chamam as funções `my_debt*` do banco
  (`SECURITY DEFINER`, filtradas por `linked_user_id`). **Nunca** saem: valor total da compra, parte dos
  outros, conta, categoria, notas, outros lançamentos e outras pessoas. O combinado da própria pessoa e o
  que passa por causa dele aparecem (BE-198, D-047). Dos cartões pré-pagos, só os que o dono compartilhou
  com ela (BE-205, D-049), pelas funções `my_prepaid_*`: nunca o valor cadastrado da recarga, nem quem mais
  vê o cartão, e os movimentos só com `show_movements`. Um teste fixa o conjunto exato de campos: campo novo
  só depois de conferir esta lista.
- **Item de recorrente** (BE-214): os itens do extrato da pessoa e de "O que devo" trazem `is_recurring`, para o app
  pôr prestações e recorrentes no topo. A API continua em ordem de data. Migração `055`: `my_debt_cycle_items`, com
  nome novo pelo mesmo motivo da D-047.
- **Queda do banco** (BE-144): conexão que cai vira uma linha `warn` e o pool abre outra. Enquanto o
  banco está fora, as rotas respondem `500` e o `/health`, `503`.
- **Conta de demonstração** (BE-193): recusa com `403 DEMO_ACCOUNT` o que muda a conta, e não os dados:
  perfil e senha, exclusão, reenvio da confirmação e acesso de agente. `password/forgot` a trata como
  e-mail sem conta, e sair com `all_sessions` encerra só a sessão de quem pediu. Rota de escrita fora de
  `{ws}`, ou em `{ws}/agent-grants`, declara `config.demo` (`allowed` ou `blocked`): um teste cobra.
  Código: `src/plugins/demo.ts`.
- **CORS**: só as origens de `CORS_ORIGINS`, com credenciais (cookie de refresh).
- **Cabeçalhos de segurança**: `@fastify/helmet` com os padrões.
- **Sessão (BE-011 a BE-013)**: access token de 15 min no `Authorization` e refresh token de 30
  dias no cookie `refresh_token_<id do usuário>` (`HttpOnly; Secure; SameSite=Strict; Path=/v1/auth`, com
  `Domain` de `COOKIE_DOMAIN`). `POST /v1/auth/refresh` exige `X-Requested-With: fetch`, rotaciona
  o token e, se um token já usado voltar depois de 10 s, revoga a sessão inteira. A sessão termina
  30 dias depois do login, mesmo renovando.
- **Várias contas no navegador** (BE-212, D-050): cada conta que entra tem o próprio cookie, até 5
  (`409 TOO_MANY_ACCOUNTS`). `user_id` em `/refresh` e `/logout` diz de qual é a sessão; sem ele, vale o
  login mais recente. `GET /v1/auth/accounts` lista as que ainda valem, e `all_accounts` no logout sai de
  todas. O dono é sempre o do token, nunca o do nome do cookie. O cookie antigo, `refresh_token`, continua
  aceito e é trocado na primeira renovação.
- **Cadastro** (BE-145): `REGISTRATION_MODE` diz quem cria conta: `open` (padrão em desenvolvimento),
  `invite` (padrão em produção) ou `closed`. O convite vale 7 dias e um uso, pode ser preso a um
  e-mail, e o banco só guarda o hash dele. `npm run invite -- --email pessoa@exemplo.com` cria um e
  mostra o link uma vez; em produção, [`invite.sh`](deploy/README.md#6-convidar-alguém-be-145).
- **Recuperar a senha** (BE-147): `POST /v1/auth/password/forgot` manda o link
  `/redefinir-senha#token=…`, que vale 1 hora e um uso (`user_tokens`, só o hash), e responde antes de
  consultar o banco, para o tempo não revelar quem tem conta. `POST /v1/auth/password/reset` grava a
  senha, encerra todas as sessões e avisa por e-mail. Um access token já emitido ainda vale até 15 min.
- **Confirmar o e-mail** (BE-148): o cadastro manda o link `/confirmar-email#token=…`, que vale 3 dias.
  Quem não confirma usa o app normalmente (`email_verified_at` em `GET /v1/me`). Convite preso ao e-mail
  e troca de senha pelo link também confirmam.
- **Excluir a conta** (BE-150): `DELETE /v1/me` pede a senha, encerra as sessões e arquiva os espaços em
  que a pessoa é a única dona. Por 30 dias, `npm run restore-user` desfaz; em produção,
  [`restore-user.sh`](deploy/README.md#8-desfazer-a-exclusão-de-uma-conta-be-150).
- **Limpeza diária** (BE-151): `src/jobs/cleanup.ts` apaga de vez o que passou do prazo
  ([tabela](deploy/README.md#9-limpeza-diária-be-151)), inclusive em ciclo fechado, e por isso roda como
  `app_owner`. Tabela nova com `workspace_id` precisa entrar em `purge_workspace()`: um teste cobra.
- **Conta de demonstração** (BE-192): uma conta com dados inventados para mostrar o app, marcada por
  `users.is_demo`. Os dados ficam em `src/modules/demo/data.ts`, em dias relativos a hoje, e são criados
  pelos serviços das rotas. Todo dia às 5h, `reset` apaga e refaz o espaço, com o mesmo `id`, como
  `app_owner`. Como essa conexão não passa pelo RLS, toda consulta de um serviço precisa filtrar por
  `workspace_id`: um teste confere que as outras contas não mudam. Em produção,
  [`demo.sh`](deploy/README.md#10-conta-de-demonstração-be-192).
- **E-mail** (BE-146): quem precisa mandar um chama `enqueueEmail(tx, …)`, que o grava em
  `email_outbox` na mesma transação da ação. A API envia a cada 10 s, com até 5 tentativas em cerca de
  7 h, e apaga o conteúdo depois. Os modelos ficam em `src/modules/email/templates.ts`. Sem `SMTP_URL`,
  o e-mail sai no log; em produção ela é obrigatória. Na dúvida se um e-mail saiu, ele vai de novo com
  o mesmo id, e o provedor descarta o repetido.
- **Exportar os dados** (BE-149): `GET {ws}/export` baixa o espaço em JSON, ou os lançamentos em CSV. O
  arquivo sai em partes, de uma transação `snapshot` com cursor (`src/db/cursor.ts`), e no máximo 2 saem
  ao mesmo tempo. Tabela nova com `workspace_id` precisa entrar em `EXPORTED_TABLES`
  (`src/modules/export/repository.ts`): um teste cobra.
- **Histórico de alterações** (BE-170): o gatilho `audit_change()` grava em `audit_log` toda escrita
  financeira, com o valor antes e depois. Quem, a origem (`app`, `agent` ou `system`) e o `request_id`
  vêm das chaves `app.*` que `withUserTx` liga na transação (`TxOptions.origin`); sem elas, a origem é
  `system`. `app_user` só lê, e só como owner do espaço. `GET {ws}/audit-log` junta num evento o que uma
  transação mudou. Guarda 24 meses. Tabela nova com `workspace_id` ganha o gatilho ou entra em
  `NOT_AUDITED` (`test/db/audit.test.ts`): um teste cobra. Regravar uma linha igual não aparece, mas
  apagar e inserir de novo aparece: prefira `ON CONFLICT DO UPDATE`.
- **Acessos de agentes de IA** (BE-162): `{ws}/agent-grants` cria, lista e revoga tokens (`agt_…`) presos
  a uma pessoa e a um espaço. O token aparece só na criação; o banco guarda o hash. `agent_grants` não
  tem RLS, então só `src/modules/agents/` a consulta (regra de lint). Quem sai do espaço perde os
  tokens junto (chave estrangeira para `workspace_members`).
- **Agentes de IA, em MCP** (BE-163): `/mcp/workspaces/{id}` é um servidor MCP sem sessão
  (`@modelcontextprotocol/server`), um endereço por espaço. Aceita só a credencial de agente
  (`config: { auth: 'agent' }`), que por sua vez não serve em `/v1`. Cada ferramenta fica em
  `src/modules/mcp/tools/`, chama os serviços da API e roda com o RLS da pessoa que autorizou, em
  transação `READ ONLY` e com no máximo 10 s. O log guarda credencial, ferramenta, duração e resultado,
  nunca argumentos nem respostas. `/mcp` fica fora do OpenAPI: as ferramentas se descrevem no próprio
  protocolo. Para testar à mão, com um token criado em `{ws}/agent-grants`:

  ```bash
  npx @modelcontextprotocol/inspector --cli http://localhost:3000/mcp/workspaces/<id> \
    --transport http --header "Authorization: Bearer agt_…" --method tools/list
  ```

  As ferramentas (BE-164) respondem perguntas de finanças, não espelham as rotas: `resumo_do_ciclo`, `vencimentos`,
  `previsao_dos_ciclos`, `buscar_lancamentos`, `gastos_por_categoria`, `faturas`, `orcamentos`, `recorrentes`,
  `parcelamentos`, `saldos_de_pessoas`, `acertos`, `reservas`, `pre_pagos`,
  `historico_de_alteracoes`, `listar_ciclos` e
  `listar_cadastros`.
  Aceitam nomes sem acento (`lib/resolve.ts`), devolvem valores em centavos e formatados, até 50 itens
  por vez, e põem o texto escrito por pessoas em `user_text`. O resultado de um ciclo é sempre o
  `projected_balance`, o "Saldo projetado" da tela: vem primeiro no resumo, e as instruções do servidor
  mandam abrir com ele. O valor combinado com uma pessoa aparece em `agreed`, e o que passa dele, em
  `deferred`, para não parecer recebido (BE-187). `pre_pagos` avisa que está fora de tudo isso (BE-206).
  Os números são sempre da pessoa "eu" do espaço: se o agente é de outro membro, as ferramentas que falam em
  "eu" trazem `point_of_view` com o nome dela (BE-207), e toda ferramenta nova diz em `usesPointOfView` se é
  uma delas. `vencimentos` junta todos os ciclos não fechados, sobre a mesma conta de `{ws}/due-items`, e
  mostra sempre as receitas (BE-208). Num ciclo só, `gastos_por_categoria` traz em `reconciliation` por que
  o total dela não é o do resumo (BE-209). `faturas` traz as datas de cada ciclo, que podem não ser as do
  cadastro, e em que fatura cai uma compra (BE-210). `historico_de_alteracoes` é só do dono do espaço, como
  na tela, e nunca mostra mudanças em quem tem acesso; coluna nova numa tabela auditada pede uma decisão em
  `lib/audit-fields.ts`, cobrada por teste (BE-211). `previsao_dos_ciclos` traz o mesmo saldo do ciclo
  aberto e dos próximos (BE-188). Ferramenta nova: um arquivo em `tools/` e uma linha em
  `tools/index.ts`. Depois de mudar nome ou descrição, `npm run mcp:eval` faz as perguntas de
  `evals/perguntas.json` a um modelo pelo Claude Code, contra a API local, e confere a ferramenta
  escolhida e a resposta. Fica fora do CI.

- **Conectar um agente por OAuth** (BE-165): em vez de colar um token, a pessoa clica em conectar no
  agente e autoriza na tela `/autorizar` do app. O `401` de `/mcp` leva aos documentos de descoberta
  (`/.well-known/…`), e `/oauth/authorize` guarda o pedido por 10 minutos. O cliente é a URL de um
  documento que ele publica (Client ID Metadata Document): não há cadastro de clientes. PKCE S256 é
  obrigatório, a volta é igual à registrada, e o código vale 60 segundos, uma vez. O documento é baixado
  sem alcançar a rede interna (`src/modules/oauth/download.ts`). `API_URL` é o endereço público da API,
  que entra nesses documentos: obrigatória em produção.

- **Tokens do OAuth** (BE-166): `/oauth/token` e `/oauth/revoke` recebem formulário e respondem erros no
  formato do OAuth (`{error, error_description}`), não no da API. O token de acesso vale 1 hora, e o de
  renovação, 30 dias, trocado a cada uso: 30 dias sem renovar encerram o acesso. O mesmo token de
  renovação ainda vale por 10 segundos, como na sessão do app; depois disso, usá-lo de novo revoga a
  autorização inteira. No banco ficam só os hashes (`agent_tokens`). Revogar na lista ou por
  `/oauth/revoke` corta na hora. Trocar a senha não desconecta os agentes, e o e-mail de aviso leva à lista.
- **Notificações, aparelhos** (BE-200, D-040): `/v1/me/push` diz se o servidor envia (`VAPID_*`) e guarda o
  endereço que o navegador deu a cada aparelho, e `/v1/me/notification-preferences`, o que a pessoa quer
  receber. O aparelho é ligado à sessão: quem revoga sessões em `src/modules/auth/repository.ts` já o apaga
  junto. O endereço só é aceito se for de um serviço de envio conhecido (`src/modules/push/endpoint.ts`),
  porque a API manda pedidos para ele. `push_subscriptions` e `notification_preferences` não têm RLS: só
  `src/modules/push/` as consulta (regra de lint). Para testar local: `deploy/setup-push.sh --print`.
- **Notificações, várias contas** (BE-213, D-051): o mesmo endereço pode ser de todas as contas logadas no
  aparelho. O toque leva `conta=<id>`. Com mais de uma, o texto termina em "Conta de Ana" e o número do ícone
  não vai; isso é decidido no envio. Registrar o aparelho tira dele as contas cuja sessão acabou.
- **Notificações, envio** (BE-201): quem precisa avisar chama `enqueuePush(tx, userId, …)`, que põe uma linha por
  aparelho em `push_outbox`, na transação da ação. A API envia a cada 10 s, cifrado para o aparelho e assinado
  com o par VAPID, no formato do [Declarative Web Push](https://webkit.org/blog/16535/meet-declarative-web-push/),
  que o iPhone mostra sem o service worker. São até 5 tentativas em cerca de 3 h, só até `expires_at`; `404` e
  `410` apagam o aparelho; outro erro `4xx` é nosso e sai no log em `error`. `topic` faz a nova substituir a que
  ainda não chegou, e vai como hash de 32 caracteres: a Apple recusa o que não decodifica como base64url (BE-199).
  O log diz o serviço, o código e o motivo da recusa, nunca o endereço nem o texto. A pessoa confere com
  `POST /v1/me/push/test`. O laço é o mesmo da fila de e-mails (`src/lib/polling-queue.ts`).
- **Notificações, lembretes de vencimento** (BE-202): a cada 5 minutos, a API procura quem tem aparelho, não
  desligou `due_reminders` e já passou da hora escolhida no próprio fuso (até as 22h). Manda no máximo um aviso
  por dia e por espaço: quem grava a linha em `due_reminders_sent` manda, e ela fica mesmo quando não havia nada
  a avisar. Só o que venceu ontem, vence hoje ou vence em exatamente `days_before` dias gera aviso; atraso mais
  antigo entra só no número do ícone. A conta é uma só, `findDueItems` (`src/modules/cycles/due-items.ts`),
  também usada por `GET {ws}/due-items`. O número da notificação soma todos os espaços da pessoa, e o da rota é
  de um. O toque abre `/ciclos/{id}?espaco={ws}`. Medido com 3 anos e meio de lançamentos num espaço: cerca de
  45 ms por pessoa, uma vez por dia. Os textos estão em `src/modules/push/due-text.ts`.
- **Chaves de acesso** (passkeys, BE-203, D-041): entrar com Face ID, Touch ID ou a digital, sem digitar nem o
  e-mail. O servidor guarda só a chave pública (`passkeys`). Criar pede a senha (`/v1/me/passkeys/options`),
  conta para o bloqueio do login e manda um e-mail de aviso; são até 10 por pessoa. Entrar é
  `/v1/auth/passkey/options` e `/login`, com a mesma sessão do login com senha. Cada desafio vale 5 minutos e
  uma tentativa, mesmo recusada. O aparelho precisa conferir a pessoa, a origem é só a de `APP_URL`, e um
  contador que volta para trás recusa (nas chaves sincronizadas ele é sempre 0). Trocar a senha não apaga as
  chaves, e o e-mail da troca diz isso. **`WEBAUTHN_RP_ID` nunca pode mudar** em produção
  (`tudoacertado.com.br`): todas as chaves deixariam de valer. As tabelas não têm RLS: só
  `src/modules/passkeys/` as consulta (regra de lint). Nos testes, `test/helpers/passkey.ts` é um aparelho que
  assina de verdade.
- **Requisito de implantação**: por causa do `SameSite=Strict`, o app e a API precisam ficar no
  **mesmo site** (mesmo domínio registrável, por exemplo `app.tudoacertado.com.br` e
  `api.tudoacertado.com.br`, com `COOKIE_DOMAIN=tudoacertado.com.br`). Em domínios
  diferentes o navegador não manda o cookie e o refresh sempre dá `401`. Em desenvolvimento, o
  frontend usa o proxy do Vite para `/v1`.
- **Limite de requisições** (`429 RATE_LIMITED` com `Retry-After`):
  - 300 por minuto por usuário em toda rota (por IP nas rotas públicas). `/health` fica de fora.
  - `POST /v1/auth/login` e `/v1/auth/register`: 10 por minuto por IP (`AUTH_RATE_LIMIT` de
    `src/plugins/rate-limit.ts` no `config.rateLimit` da rota). Igual em `/v1/auth/password/reset`.
  - `POST /v1/auth/password/forgot`: 10 por hora por IP e 3 por hora por conta. Este último conta no
    banco e não aparece na resposta.
  - `GET {ws}/export`: 5 por hora por usuário.
  - `/mcp`: 60 por minuto por credencial de agente, num contador que não mexe no do app.
  - `/oauth/authorize`: 30 por minuto por IP. `/oauth/token` e `/oauth/revoke`: 60, cada uma.
  - `POST /v1/me/email/resend`: 1 por minuto e 5 por dia por conta, também no banco.
  - 5 falhas seguidas de login do mesmo e-mail bloqueiam o e-mail por 15 min
    (`app.loginLockout`, `src/modules/auth/lockout.ts`).
- **Senhas** (Argon2id): conferidas e geradas sem conexão do banco, com no máximo 4 cálculos ao
  mesmo tempo por processo; os outros esperam a vez (BE-132, `src/lib/password.ts`).
- **`TRUST_PROXY=true`** quando a API roda atrás de proxy ou load balancer: o IP do cliente passa
  a vir do `X-Forwarded-For`. Sem isso, todos os clientes dividem o limite do IP do proxy. Não
  ligue com a API exposta direto, senão o cliente escolhe o próprio IP.

### Limitações conhecidas

- Os contadores do limite de requisições e do bloqueio por e-mail ficam **em memória**: valem
  para **uma** instância da API e zeram a cada reinício. Para rodar mais de uma instância, trocar
  o store do `@fastify/rate-limit` e o `LoginLockout` por Redis.

## Decisões de projeto

Decisões tomadas na implementação que mudam ou completam a especificação. A lista completa, com o
contexto de cada uma, fica no registro de decisões da especificação do backend
(`backend/README.md`, seção 8).

- **D-001 · Claim `sid` no access token (BE-016).** O access token leva `sid` = `family_id` do
  refresh token que o emitiu, e `request.user` ganha `sessionId`. Serve para a troca de senha
  (`PATCH /v1/me`) derrubar as outras sessões e manter a atual, já que o cookie do refresh
  (`Path=/v1/auth`) não chega em `/v1/me`. Token sem `sid` continua aceito, e aí a troca derruba
  todas as sessões. Código: `src/lib/jwt.ts`, `src/plugins/auth.ts`,
  `src/modules/auth/session.ts`.
- **D-002 · Renumerar parcelamento não pode repetir número de ciclo fechado (BE-083).** Mudar o
  `first_reference_month` de um parcelamento renumera as parcelas dos ciclos abertos e planejados.
  Se uma delas ficaria com o número de uma parcela que já está num ciclo fechado (ex.: a 5ª em
  nov, fechado, e a mudança faria de dez a 5ª), o `PATCH` dá `422 BUSINESS_RULE`
  `installment_number_in_closed_cycle`, com `installment_number`. Sem isso, o índice único
  `(plano, número)` impedia recriar a parcela e ela sumia do ciclo aberto. Código:
  `updatePlan` em `src/modules/installments/service.ts`.
- **D-003 · O que eu devo a uma pessoa conta como despesa (BE-110).** Saldo negativo de uma pessoa
  no ciclo deixa de sair no checklist como receita já recebida e vira o item `payable`
  (`type: expense`, `amount_cents` em módulo, não quitado), que entra em `pending_expense_cents` e
  no saldo projetado. Quita-se com `POST {ws}/settlements` e `settle_balance: true`. Todo item do
  checklist e de `pending_items` ganha `pending_cents` (quanto ainda falta; quitado: 0), e
  `cycle_summary` soma essa coluna. Muda BE-056, BE-058 e BE-059. Código:
  `migrations/008_checklist_payable.sql` e `src/modules/cycles/`.
- **D-004 · Pago por outra pessoa: casos que a especificação não dizia (BE-111).** Além das regras
  da issue: lançamento gerado por recorrente não aceita `paid_by_person_id`
  (`422 paid_by_with_recurring`); desfazer o pagamento dá `422 paid_by_always_settled`; ao voltar
  para "eu", o lançamento com `due_date` fica pendente e sem ele continua pago; reaplicar uma regra
  de divisão que poria um terceiro num lançamento pago por outra pessoa não muda nada e dá
  `422 third_party_share`, com `transaction_ids`. Código: `validatePaidBy` em
  `src/modules/transactions/refs.ts` e `updateSplitRule` em `src/modules/split-rules/service.ts`.
- **D-005 · Fechar o ciclo passa o saldo das pessoas para o seguinte (BE-113).** O saldo de cada
  pessoa, positivo ou negativo, vai para o próximo ciclo não fechado; sem ele, passa quando o
  próximo for criado (`generated.carryovers`). A resposta do fechamento traz `carryovers`, e as
  pessoas saem de `pending_items`, mesmo sem próximo ciclo (`to_cycle: null`). Reabrir desfaz a
  passagem, ou dá `422 carryover_in_closed_cycle` se o destino já fechou. Criar, abrir, fechar e
  reabrir ciclos do mesmo espaço rodam um de cada vez (`pg_advisory_xact_lock`). Muda BE-052,
  BE-055, BE-056 e BE-057. Código: `src/modules/cycles/carryover.ts`.
- **D-006 · O que falta de uma fatura é a fatura menos o que foi pago (BE-116).** Antes, qualquer
  pagamento quitava a fatura inteira. Agora ela pode estar `open`, `partial` ou `paid`, e uma
  compra depois do pagamento volta a aparecer como pendente. `settled_amount_cents` é o total pago:
  informar de novo substitui, e repetir sem valor completa. Com a fatura paga em parte, os
  lançamentos do cartão contam como não pagos. Pagar a mais não vira crédito, e fatura negativa sem
  pagamento continua abatendo do que falta pagar, como antes. Muda BE-056, BE-058, BE-059, BE-061,
  BE-062, BE-070, BE-082 e BE-092. Código: view `statement_totals`.
- **D-007 · O resto da fatura paga em parte passa para a seguinte (BE-117).** Ao fechar o ciclo, o
  que faltou entra na próxima fatura do cartão (`carried_in_cents`), que é criada se não existir, e
  a de origem fica quitada. Ela sai de `pending_items` e vem em `carryovers`
  (`kind: "statement"`), como as pessoas na D-005. Fatura sem pagamento registrado não passa e
  continua em `pending_items`. O valor transferido não é lançamento: não entra na lista nem nos
  totais por categoria. Muda BE-034, BE-052, BE-056, BE-057, BE-059, BE-061 e BE-070. Código:
  `src/modules/cycles/carryover.ts` e view `statement_totals`.
- **D-008 · Fechar o ciclo guarda os orçamentos, e arquivar a categoria apaga o padrão (BE-121).**
  O limite padrão vale para todos os ciclos, então mudá-lo mudaria também o que os já fechados
  mostram. Ao fechar, cada limite padrão vira o limite próprio daquele ciclo, se ele ainda não tem
  um. Ciclo fechado só mostra os limites guardados nele: um padrão criado depois não aparece
  (BE-136). Reabrir mantém esses limites: para voltar a seguir o padrão, remova o do ciclo. Arquivar
  uma categoria apaga o limite padrão dela e das subcategorias, e desarquivar não o traz de volta.
  Muda BE-038, BE-052, BE-055, BE-056 e BE-057. Código: `src/modules/budgets/repository.ts`.
- **D-009 · O aporte nas reservas conta como conta a pagar do ciclo (BE-126).** Todo ciclo novo nasce
  com o aporte de cada reserva ativa (`generated.goal_contributions`), sem passar do que falta para o
  alvo, descontado o que os outros ciclos não fechados ainda vão aportar. Ele reduz o saldo
  projetado até ser feito. Ao fechar, o aporte não feito vem em `pending_items` e não passa para o
  ciclo seguinte: o mês seguinte já tem o seu. Arquivar a reserva tira o planejado dos ciclos não
  fechados. Muda BE-052, BE-056, BE-058 e BE-059. Código: `src/modules/goals/plan.ts`.
- **D-010 · As parcelas somam o total, e a primeira leva a diferença (BE-130).** Com o total, cada
  parcela é o total ÷ quantidade para baixo, e a primeira leva o resto, ou o valor de
  `first_installment_amount_cents`. Total e parcela juntos precisam bater. No `PATCH`, mudar só a
  parcela ou só a quantidade mantém o valor das parcelas e ajusta o total do plano para a soma; para
  redividir o mesmo total em outra quantidade, envie os dois. Planos antigos e parcelas de ciclo
  fechado não mudam. Muda BE-080 a BE-083, BE-085, BE-086 e BE-087. Código:
  `src/modules/installments/amounts.ts`.
- **D-011 · Ninguém fica com parte de sinal oposto ao do valor (BE-131).** "Eu" continua com o resto
  do arredondamento, menos quando ele tem o sinal oposto ao do valor ou quando "eu" tem 0% (ou não
  está na regra). Nesses casos "eu" fica com 0 e a diferença vai para as outras pessoas, 1 centavo de
  cada, da maior parte para a menor; empate segue a ordem da regra. Partes já gravadas não mudam.
  Muda BE-045. A tabela de casos em `test/fixtures/split-cases.json` é a mesma do front. Código:
  `splitAmount` em `src/lib/money.ts`.
- **D-012 · Servidor na Hostinger, com um usuário `admin` (BE-140).** A VPS é da Hostinger (1 vCPU,
  4 GB, AlmaLinux 9), porque o pagamento na HostGator não passou. A especificação desligava o login de
  root e deixava só o `deploy`, sem `sudo`: ninguém conseguiria administrar o servidor. Por isso
  existe o `admin`, que entra só por chave e tem `sudo` sem senha. O root por SSH fica recusado de
  fora, menos para o console do painel da Hostinger, que entra por um endereço local da máquina e é o
  acesso de emergência. Código: `deploy/setup-server.sh`.

- **D-013 · Teste mensal de restauração no GitHub, com chave própria (BE-143).** As cópias são
  criptografadas para duas chaves do `age`: a principal, que fica só com o Thales, e outra só para o
  teste mensal, guardada como segredo do GitHub junto com uma credencial que só lê o bucket. A
  segunda pode ser trocada sem mexer na primeira. Quem controla o GitHub já conseguiria ler o banco,
  porque publica a API, então isso não abre um acesso novo relevante. Destino: Backblaze B2, que
  aceita credencial que só grava. Arquivo vencido ainda fica 30 dias antes de ser apagado. Código:
  `deploy/backup.sh`, `deploy/restore.sh` e `.github/workflows/restore-test.yml`.
- **D-014 · Monitor externo no UptimeRobot, e certificado conferido pelo servidor (BE-144).** O
  UptimeRobot confere a cada 5 minutos, no plano gratuito. Ele não deixa escolher avisar só depois de
  2 falhas, então o aviso pode vir na primeira. O aviso de certificado perto de vencer é pago lá, por
  isso o próprio servidor confere o certificado e o disco de hora em hora, e avisa pelo Healthchecks.
  Código: `deploy/check-server.sh` e `deploy/setup-monitoring.sh`.
- **D-015 · E-mails pelo Resend (BE-146).** Plano gratuito de 3.000 por mês e 100 por dia, por SMTP,
  então trocar de provedor é trocar o `SMTP_URL`. Ele aceita um id que evita entregar o mesmo e-mail
  duas vezes. O remetente é do próprio domínio (`nao-responda@tudoacertado.com.br`), com DKIM e DMARC.
  Código: `src/lib/mailer/` e `src/modules/email/`.
- **D-016 · O ciclo vai do salário à véspera do próximo, e tudo vence dentro dele (BE-155).** Antes, a
  fatura vencia no primeiro dia de vencimento depois do último fechamento do ciclo, e podia cair fora
  dele, enquanto os recorrentes venciam sempre dentro. Agora a fatura de um ciclo é a que **vence** nele,
  pela mesma regra (`dayInCycle`), e fecha no último dia de fechamento antes do vencimento. Uma compra no
  cartão vai para o ciclo em que a fatura dela vence, que pode não ser o que contém a data. Cartão sem
  dia de fechamento fica com `closing_date` nulo. Código: `statementDates` em `src/lib/dates.ts` e
  `suggestCardCycle` em `src/modules/cycles/service.ts`. Mudar as datas de um ciclo recalcula os
  vencimentos pendentes que ele gerou, menos os que o usuário ajustou (BE-156, `realign.ts`). A fatura
  de um ciclo pode ter datas próprias (`custom_dates`), que nenhum recálculo apaga (BE-157), e o
  mesmo vale para o vencimento de um recorrente ou de uma parcela fora do cartão (BE-158).
- **D-018 · Receita não fica em cartão de crédito (BE-159).** O checklist deixa de fora o que é de
  cartão, e a fatura soma só despesas, então a receita num cartão sumia do ciclo. Agora dá
  `422 income_on_credit_card`, e a conta de um recorrente de receita não pode virar cartão
  (`422 account_has_recurring_income`). Estorno continua sendo despesa negativa. As receitas já
  gravadas em ciclos não fechados ficam sem conta (migração `026`), menos as de recorrente arquivado.
  Muda BE-033, BE-071, BE-073, BE-091 e BE-092. Código: `rejectIncomeOnCard` em
  `src/modules/transactions/refs.ts`.
- **D-019 · O orçamento entra nas despesas do ciclo (BE-167).** Antes ele só avisava. Agora pesa pelo
  maior valor entre o limite e a minha parte do gasto, como na planilha de origem, até ser fechado
  naquele ciclo; daí em diante, vale só o gasto. O gasto já entra pelos lançamentos e pelas faturas,
  então o que se soma é o que falta gastar (`reserved_cents`), num item `budget` do checklist. Quando pai
  e filha têm limite, o reservado da filha sai do reservado do pai. Fechar o ciclo encerra as reservas,
  que não são pendência nem passam para o seguinte, e reabrir as devolve. Os totais por categoria
  continuam reais. Muda BE-058, BE-059, BE-060, BE-120, BE-121 e BE-122. Código: view `cycle_budgets`,
  tabela `budget_closures` (migração `027`) e `src/modules/budgets/`.
- **D-020 · Receitas e despesas com uma pessoa entram na conta dela (BE-168).**
  `counterparty_person_id` era só informativo: a mesada paga pelo pai aparecia ao lado do saldo dele.
  Agora a receita soma no que a pessoa me paga, e a despesa fora do cartão, no que eu pago a ela, pelo
  valor inteiro. O lançamento deixa de ser item do checklist e faz parte do item da pessoa, então nada
  conta duas vezes. `settled_at` dele vale como acerto, e um acerto que zera a conta quita o lançamento.
  O item da pessoa passa a valer o saldo mais o que já foi acertado, e quem teve dinheiro nos dois
  sentidos tem um item em cada lista. O combinado (BE-114) desconta só o que a pessoa pagou. O que não
  foi pago passa para o ciclo seguinte no saldo dela. Muda BE-056, BE-058, BE-059, BE-070, BE-075,
  BE-076, BE-103, BE-104 e BE-114. Código: view `person_entries` (migração `028`).

- **D-021 · Partes manuais de um parcelamento valem por parcela (BE-169).** Parcelamentos e recorrentes
  aceitam `shares`, como o lançamento, e cada lançamento gerado nasce com elas. No parcelamento, o valor
  de cada pessoa é o de uma parcela. Se a primeira é diferente (D-010), cada um paga a mesma proporção,
  com o arredondamento da D-011: R$ 100,00 em 3x tudo de outra pessoa continua tudo dela, inclusive o
  centavo a mais. `my_ratio` passa a considerar as partes manuais. Mudar o valor para menos que a soma
  das partes dá `422 shares_exceed_amount`. Muda BE-080 a BE-087, BE-090 a BE-092 e BE-094. Código:
  tabelas `installment_plan_shares` e `recurring_template_shares` (migração `029`) e
  `src/modules/split-rules/manual-shares.ts`.

- **D-022 · O valor ajustado num ciclo não é apagado pela edição do recorrente (BE-173).** A conta de
  luz se repete, e o valor não. Mudar o valor ou a divisão do lançamento de um recorrente vale só
  naquele ciclo e liga `custom_amount`, como `custom_dates` faz com o vencimento (BE-158). Editar o
  recorrente com `apply_to_pending` mantém o valor e a divisão ajustados e atualiza o resto; trocar
  entre despesa e receita desfaz o ajuste. `custom_amount: false` volta ao valor e à divisão atuais do
  cadastro. Muda BE-059, BE-073 e BE-092. Migração `030`.

- **D-024 · Parcelamento que uma pessoa me paga (BE-175).** Emprestei R$ 1.000 e recebo em 10x: um
  parcelamento agora pode ser `income`, com `counterparty_person_id` e `due_day` (opcional) no lugar da
  conta, sem divisão. Cada parcela é uma receita com a pessoa, então entra na conta dela pela D-020. A
  lista e os totais de Prestações trazem só o que eu pago, a não ser com `type=income`, e a projeção e o
  saldo por credor nunca contam o que me pagam. O tipo não muda depois de criado. A D-023 é do frontend.
  Muda BE-080 a BE-087, BE-103, BE-156 e BE-158. Migração `031`.

- **D-025 · Parcelamento que eu pago a uma pessoa (BE-177).** Minha mãe pagou o iPhone à vista e eu
  devolvo a ela em 24x: o parcelamento `expense` aceita `counterparty_person_id`, para quem vai o
  dinheiro. Cada parcela é uma despesa com a pessoa, então entra no que eu pago a ela pela D-020. Com a
  pessoa, a conta é opcional (de onde o dinheiro sai) e `due_day` vale antes do dia da conta. No cartão
  não, porque quem se paga é a fatura (`422 person_on_credit_card`). Continua sendo o que eu devo: entra
  na lista, nos totais e na projeção, e em "por credor" o credor é a pessoa. Muda a D-024 e BE-080 a
  BE-087. Migração `032`.

- **D-026 · Excluir um parcelamento apaga tudo, menos em ciclo fechado (BE-178).** Quitar ou cancelar
  mantém o histórico; excluir é para o que não devia existir. O plano e todas as parcelas somem, pagas ou
  não, sem desfazer. Se alguma parcela está num ciclo fechado, nada é excluído
  (`422 installments_in_closed_cycles`, com os ciclos): reabra-os antes, para a exclusão ser inteira e o
  ciclo fechado continuar sem mudança. Os acertos já registrados com a pessoa ficam. A exclusão é suave
  (`deleted_at`, que exige `cancelled_at`), e a limpeza diária apaga de vez depois de 90 dias. Muda
  BE-059, BE-080 a BE-087 e BE-151. Migração `033`.

- **D-028 · Excluir um ciclo planejado apaga o que está nele (BE-179).** Só o ciclo `planned`, futuro ou
  reaberto; o atual e o fechado não (`422 not_planned`). O que foi feito à mão nele não impede: a tela
  avisa com `deletion-preview` e, confirmando, tudo é apagado de vez, sem desfazer. O que é automático
  (faturas, recorrentes, parcelas e aportes) volta se o ciclo for criado de novo. Saldos e restos de
  fatura que tinham vindo de ciclos fechados não se perdem: passam para o próximo ciclo não fechado ou
  esperam o próximo ciclo criado. Muda BE-050 a BE-057, BE-113 e BE-117. Sem migração. A D-027 é do
  frontend.

- **D-029 · O que passa do combinado segue de ciclo em ciclo (BE-184).** A previsão andava um ciclo só:
  com R$ 1.400,00 combinados em dois ciclos seguidos, o terceiro mostrava só o que era dele, e o resto da
  dívida sumia até um ciclo fechar. Agora o que chega previsto num ciclo conta também no que passa dele:
  previsto + saldo − o que falta do combinado, nunca menor que 0. Num ciclo sem combinado, espera-se o
  valor inteiro nele, e nada segue. `deferred_cents` passa a incluir o previsto que veio. O saldo real e
  a passagem ao fechar não mudam. Muda BE-103, BE-104 e BE-114. Código: view `person_cycle_deferred`
  (migração `034`).

- **D-030 · Servidor OAuth próprio, só com o que os agentes usam (BE-165).** Para conectar pelo Claude, a
  API precisa ser um servidor de autorização. Avaliado o `oidc-provider` 9.16, que é mantido e
  certificado: traz OpenID Connect, sessões e cookies próprios, um segundo framework (Koa) e uma camada de
  armazenamento genérica. A sessão, a tela de autorização (que fica no app), o acesso preso a um espaço, a
  lista de `agent_grants` e a tolerância na renovação teriam que ser escritos do mesmo jeito, em volta
  dele. Um provedor pronto custaria à parte e guardaria as contas fora daqui. O que se precisa é pouco: um
  fluxo (código com PKCE), clientes públicos e tokens opacos, sem chaves nem JWT. Fica em
  `src/modules/oauth/`, sem acrescentar o resto do padrão. Se um dia for preciso login por terceiros ou
  clientes com segredo, a biblioteca volta à mesa antes de crescer isto. Muda BE-165 e BE-166. Migrações
  `037` e `038`.

- **D-031 · O total de receitas do ciclo conta só o combinado (BE-186).** `total_income_cents` somava tudo
  o que a pessoa devia no ciclo, inclusive o que passava do combinado e já contava como previsto no ciclo
  seguinte: o mesmo dinheiro em dois totais, e receitas menos despesas davam um saldo melhor que o real.
  Agora conta o que ela já pagou mais o que falta do combinado, e o resto vem em `deferred_income_cents`.
  Por isso `total_income_cents − pending_income_cents` é sempre o que já entrou. O saldo projetado, o que
  falta receber e o item da pessoa no checklist não mudam. Muda BE-058. Sem migração. Código:
  `findCycleSummaries` em `src/modules/cycles/repository.ts`.

- **D-032 · Uma conta de demonstração só, refeita todo dia (BE-192).** Para mostrar o app a alguém de
  fora, uma conta compartilhada por quem recebe o login. A pessoa pode mexer em tudo nos dados, porque é
  assim que se conhece o app, e às 5h o espaço é apagado e refeito com datas contadas a partir de hoje.
  Só leitura mostraria as telas e não as funcionalidades; uma conta por visitante exigiria criação pública
  de contas, limite de abuso e expiração; dados fixos envelhecem e estragam. Limite aceito: duas pessoas ao
  mesmo tempo veem as mudanças uma da outra. O que afeta a conta, como trocar a senha, a API
  recusa (BE-193): senão um visitante deixaria os outros de fora. Migração `039`. Código: `src/modules/demo/`.

- **D-033 · O histórico cobre o dinheiro, e não a limpeza (BE-170).** Ficam de fora os cadastros
  (pessoas, contas, categorias e regras), os membros e as credenciais. A limpeza diária e a troca dos
  dados da demonstração também: elas apagam de vez o que já tinha saído de uso, e a exclusão foi
  registrada quando a pessoa a fez. Além do que a especificação pedia, cada linha guarda `item` (a
  descrição, o nome ou os ids que dizem qual é o item) e o nome da credencial do agente, para continuar
  legível depois que o item ou o acesso some. Nas partes, `row_id` é o do lançamento, parcelamento ou
  recorrente, então filtrar por ele traz tudo. Muda BE-149 e BE-151. Migração `040`.

- **D-034 · O saldo no banco entra no projetado e acompanha o checklist (BE-194).** O projetado era só o
  que falta receber menos o que falta pagar: recebido o salário, o dinheiro sumia da conta. Agora o ciclo
  atual pode ter um saldo no banco, que se soma a isso. Marcar um item move o saldo sozinho (fatura,
  conta, receita, acerto, aporte e retirada), então pagar o que estava previsto não muda o projetado, e
  há um ajuste à mão para o resto. Guarda-se o valor informado e o que já tinha entrado e saído naquele
  momento; o de agora é calculado na leitura, então desmarcar, editar ou excluir também o corrige. Ao
  abrir outro ciclo, o saldo segue para ele. Fica fora das receitas do ciclo e da comparação entre
  ciclos, porque somaria de novo a cada mês. Limites aceitos: o app não sabe de que conta saiu cada
  pagamento, e pagar um item de um ciclo que ainda não abriu não mexe no saldo; os dois se corrigem no
  ajuste. Muda BE-052, BE-055, BE-058 e BE-164. Migração `041`. Código:
  `src/modules/cycles/bank-balance.ts` e view `cycle_settled`.

- **D-035 · Regras de quem tem vários espaços (BE-180).** O limite de 10 conta só os espaços ativos de que
  a pessoa é dona: ser convidada nunca é barrado pelo limite dela. O padrão é o escolhido, depois o mais
  antigo de que ela é dona e, sem nenhum, o mais antigo dos outros; antes, quem só participava do espaço
  de alguém ficava sem padrão. Arquivar vale para todos os membros e tira os agentes, que não leem espaço
  arquivado. Trocar o próprio nome só renomeia o "eu" dos espaços que a pessoa criou: com dois donos, "eu"
  continua sendo quem criou. Muda BE-012, BE-015, BE-016 e BE-020. Migração `042`.

- **D-036 · Os membros entram no histórico (BE-181).** A D-033 deixava os membros de fora, quando não havia
  como mudá-los. Agora entrar, mudar de papel e sair ficam registrados, com o nome da pessoa. Criar um
  espaço não gera registro. Quem passa a `viewer` perde os acessos de agentes: ele não poderia mais vê-los
  nem revogá-los. Muda BE-170. Migração `043`.

- **D-037 · Como o convite se comporta nos casos que a issue não previa (BE-182).** Quem recebe acesso
  `person` não vira membro: nem o nome do espaço aparece na lista dela. O dono a vê em `guests` e a remove
  como a um membro. Aceitar confirma o e-mail, porque o link chegou por ele, e faz o espaço abrir primeiro
  se o próprio da pessoa ainda está vazio. O convite autoriza o cadastro sem ser gasto, para depois ser
  aceito. Quem deixa de ser dono perde os convites que mandou. Quem convida nunca fica sabendo se o e-mail
  tem conta. Muda BE-145 e BE-181. Migração `044`.

- **D-038 · O que a pessoa ligada vê (BE-183).** O nome mostrado é o da pessoa "eu" do espaço, que é com
  quem ela tem a conta, e não o de quem mandou o convite: os dois podem ser diferentes, e o convite é
  apagado depois de 90 dias. O nome do espaço também aparece, como no convite. O saldo é o real do extrato;
  a previsão e o adiado ficam de fora, porque revelam o combinado. O número da parcela aparece ("3 de 12").
  Do que ela mesma pagou, só sai a parte que lhe devem. Espaço arquivado some da lista. Migração `045`.

- **D-040 · Notificações por Web Push, enviadas pela própria API (BE-200).** Sem Firebase nem outro serviço no
  meio: o navegador já dá o endereço de envio, e o par VAPID basta para assinar, sem custo nem conta de
  desenvolvedor. O aparelho sai com a sessão que o ligou, mas não quando ela só vence: os lembretes seguem
  até a pessoa sair. O access token que ainda vale depois da saída não religa o aparelho (`401`). Na conta de
  demonstração, ligar e mudar as preferências dá `403`, porque os visitantes a dividem. Migração `046`.

- **D-041 · Chaves de acesso conferidas com `@simplewebauthn/server` (BE-203).** A conferência do WebAuthn tem
  muitos passos fáceis de errar, então ela não é escrita à mão. A senha continua existindo: a chave é outra
  porta, e não um segundo fator. Só se aceita o que os navegadores mandam sem certificado do fabricante, porque
  a biblioteca buscaria na internet os endereços escritos nele. O domínio das chaves é `tudoacertado.com.br`, e
  não `app.`, para o app poder mudar de endereço dentro dele. Migração `049`.

- **D-044 · A fatura fechada vale o que o banco cobrou (BE-197).** A fatura era só uma projeção: o fechamento
  previsto no cadastro e a soma dos lançamentos. Fechá-la, à mão, grava a data e o valor reais, e o valor real
  substitui a soma em todas as contas do ciclo. A diferença não vira lançamento, porque ninguém sabe a que
  categoria ou pessoa ela pertence: fica à vista até a compra que faltou ser lançada, e entra na conta entre o
  total por categoria e o resumo. O valor já inclui o resto da fatura anterior, como o banco cobra. Fechar não
  paga a fatura nem fecha o ciclo. A data real decide a fatura de uma compra nova; as já lançadas do lado
  errado só mudam se o usuário escolher, e reabrir não as traz de volta. Os recálculos não mexem em fatura
  fechada, e um cartão com uma delas num ciclo não fechado não troca de tipo. Muda BE-033, BE-054, BE-059,
  BE-061, BE-155, BE-157 e BE-191. Migração `050`. Código: `src/modules/cycles/statement-close.ts`.

- **D-047 · A pessoa ligada vê o próprio combinado (BE-198).** A D-038 escondia o combinado e a previsão, e
  "O que devo" mostrava a dívida inteira no ciclo enquanto o extrato do dono mostra o combinado. O combinado é
  um acordo entre os dois, então ela vê o seu, o que passa para o próximo ciclo e o que chegou do anterior, com
  os números de `person_cycle_expected`. O saldo real e o total não mudam. O resto do que a D-038 esconde
  continua escondido, e o combinado de outra pessoa também. Um ciclo só com previsão entra na lista. A função
  nova, `my_debt_cycle_balances`, tem outro nome para a API anterior continuar lendo `my_debt_cycles` durante o
  deploy; a antiga pode sair numa migração futura. A D-046 é do frontend. Migração `051`.
- **D-048 · Pré-pago é só acompanhamento: fica fora de ciclos e totais (BE-204).** Vale-alimentação e
  vale-refeição têm tabelas próprias, `prepaid_cards` e `prepaid_movements`, sem `cycle_id`. O cartão não é
  uma conta e o gasto não é um lançamento, então nenhum total, categoria ou orçamento precisa aprender a
  ignorá-los, e fechar um ciclo não trava o cartão. O saldo é a soma dos movimentos, vale para hoje (data
  futura dá `422 future_date`) e pode ficar negativo. Conferir o saldo grava a diferença como ajuste. A
  recarga não entra sozinha, porque a data real muda com fim de semana e feriado: o cartão só avisa que ela
  era esperada, e registrar a recarga ou conferir o saldo resolve. Código: `src/modules/prepaid/`. Migração
  `052`.
- **D-049 · O dono escolhe, cartão por cartão, quem mais o vê (BE-205).** Amplia a D-038: a pessoa ligada
  pode ver cartões pré-pagos junto de "O que devo", mas nenhum nasce compartilhado, e só o `owner` decide.
  O padrão mostra o saldo sem os movimentos, porque a descrição diz onde o dono comeu. São rotas próprias,
  `/v1/debts/{personId}/prepaid-cards`, e não campos em `/v1/debts`: o pré-pago não é dívida e não entra em
  nenhum saldo de lá. Desligar a pessoa apaga o compartilhamento, por um gatilho em `people`, para o acesso
  não voltar num convite novo nem passar a outra pessoa no mesmo cadastro. Arquivar o cartão só esconde.
  Migração `053`.
- **D-050 · Uma sessão por conta no navegador, e a aba diz qual usar (BE-212).** Entrar com outra conta
  escrevia por cima do cookie da primeira. Agora há um cookie por conta, com o id no nome, e os refresh tokens
  continuam fora do alcance do JavaScript. O servidor não guarda uma "conta ativa": duas abas podem estar em
  contas diferentes, e uma renovação em segundo plano de uma nunca troca a da outra. Sem `user_id` vale o
  login mais recente, que é o que a versão anterior do app espera; por isso a API pode ser publicada antes
  dele, e ninguém precisa entrar de novo. Rotação e detecção de reuso são por conta. O limite de 5 existe
  para o cabeçalho `Cookie` ficar pequeno. Trocar de conta não pede senha: quem desbloqueou o aparelho já
  tinha acesso às duas sessões. Muda BE-011 a BE-014, BE-150 e BE-203.
- **D-051 · Notificações de todas as contas logadas no aparelho (BE-213).** O navegador tem um endereço de envio
  só, e ele era de uma pessoa: trocar de conta calaria os lembretes da outra. Agora é um par de endereço e
  pessoa. Quem sai deixa de receber, como antes; quem só deixou a sessão vencer deixa de receber quando outra
  conta registra o aparelho. O aviso diz de quem é, mesmo com a opção de esconder nomes e valores, porque sem
  isso não dá para saber que conta abrir. Muda BE-200, BE-201 e BE-202. Migração `054`.
- **D-054 · A reserva pode não ter alvo (BE-215).** Pedido do Thales. `target_cents` aceita `null`. Sem alvo não
  há quanto falta, previsão nem data desejada: esses campos vêm `null`, e tirar o alvo apaga a data. O aporte
  mensal entra inteiro em cada ciclo, sem o limite da D-009. Muda BE-123, BE-124 e BE-126. Migração `056`.
- **D-055 · O ajuste do saldo da reserva não pertence a um ciclo (BE-215).** Pedido do Thales: a reserva rende.
  `PUT {ws}/goals/{id}/balance` recebe quanto há agora e grava a diferença como movimento `adjustment`, com a
  data de hoje e `cycle_id` nulo. O rendimento não saiu da conta nem voltou para ela: se contasse como aporte,
  marcaria o do mês como feito e baixaria o saldo no banco. Por isso fica fora do checklist, do resumo e da
  trava de ciclo fechado. O planejado dos ciclos já criados não muda. A exportação passa a `schema_version` 2.
  Muda BE-123, BE-125 e BE-149. Código: `src/modules/goals/movements.ts`. Em `GET {ws}/cycles/{id}/goals`
  (BE-216), o ajuste conta no ciclo do período em que foi feito, e o aporte, no ciclo a que pertence.
- **D-057 · O orçamento geral conta só o gasto avulso sem outro orçamento (BE-217).** Pedido do Thales: reservar
  um valor por ciclo para gastos gerais, sem categoria. É a linha de `budgets` com `category_id` nulo, e nas rotas
  vale `general` no lugar do id. Conta a minha parte das despesas do ciclo que não são de recorrente nem parcela e
  cuja categoria, ou a principal dela, não tem limite que vale naquele ciclo; despesa sem categoria entra. Limite
  fechado no ciclo continua dono dos gastos dele, para fechar um não encher o outro. Assim nenhum gasto está no
  geral e num orçamento de categoria, e criar ou apagar um limite passa os gastos de um lado para o outro, menos
  em ciclo fechado. O resto é da D-019 e da D-008. A regra está uma vez só, na view `general_budget_entries`, que
  soma o gasto e filtra `GET {ws}/transactions?budget=general`. A exportação passa a `schema_version` 3. Muda
  BE-059, BE-070, BE-120, BE-121, BE-122, BE-149 e BE-167. Migração `057`.
- **D-059 · O mesmo conteúdo não é testado duas vezes (BE-218).** Pedido do Thales: o CI demorava até 15 minutos
  e rodava igual no PR para a `dev`, no PR para a `main` e antes do deploy. Quando todos os jobs passam, o CI
  guarda por 7 dias a prova `ci-full-<tree>`; o tree é o resumo que o Git faz de todos os arquivos. Com prova,
  os testes são pulados e o CI termina verde, o que libera o deploy. Um arquivo diferente, uma falha na consulta
  ou a prova de um fork fazem rodar tudo. Código: `.github/workflows/ci.yml`. Vale também no frontend (FE-182).
  O PR para a `dev` testa menos: os testes do servidor (`deploy-scripts` e `deploy-stack`) só rodam quando ele muda
  algo que eles usam, e dos outros testes rodam os módulos que mudaram e os que usam o que mudou (BE-221). A regra
  está em `scripts/ci/affected.ts`; migração, código comum ou arquivo desconhecido rodam tudo. O PR da `dev` para a
  `main` testa tudo, e é ele que pega o que a escolha não vê, como um módulo que lê a tabela de outro só pelo SQL.

## Produção

O passo a passo do servidor está em [`deploy/README.md`](deploy/README.md) (M10).

## Testes

`npm test` sobe **um** container do PostgreSQL 16 por execução, cria os papéis, roda as migrações e
executa os testes contra ele. Só precisa do Docker rodando.

Os arquivos rodam em paralelo, até 8 por vez, e cada processo do Vitest tem a própria cópia do banco migrado
(`gastos_w1`, `gastos_w2`...), para o `resetDb()` de um não apagar os dados do outro (BE-219). Endereço do banco num
teste: `workerDb()`, nunca `inject()`. O que vale para o servidor inteiro, como um papel, precisa de nome usado num
arquivo só. Esse PostgreSQL não espera o disco (`fsync=off`), porque é descartável. Para investigar com um arquivo
por vez: `npm test -- --maxWorkers=1`. No CI, os arquivos se dividem ainda em duas máquinas (`--shard`).

As imagens (PostgreSQL e Node) vêm de `public.ecr.aws/docker/library`, o espelho das imagens oficiais
no Amazon ECR Public, que não tem o limite de downloads do Docker Hub (BE-133). No GitHub, se ele recusar por limite de dados (`429`), `deploy/test/pull-images.sh` baixa do espelho do Google (BE-185). Para usar outra nos
testes: `POSTGRES_IMAGE=postgres:16 npm test`. A única exceção é o Ryuk, que o Testcontainers usa
para limpar containers e só existe no Docker Hub: roda na sua máquina, e no CI fica desligado
(`TESTCONTAINERS_RYUK_DISABLED`), porque o runner é descartado no fim.

No GitHub, o CI pula os testes quando o mesmo conteúdo já passou inteiro nos últimos 7 dias (D-059). Para testar
assim mesmo: Actions > CI > Run workflow, com `force` marcado.

Os testes de cada módulo ficam em `test/modules/<módulo>/`, com o nome da pasta em `src/modules/`; um teste cobra.
Para rodar só um: `npm test -- test/modules/cycles/`. Para rodar o mesmo que o PR para a `dev` rodaria, com o que você
mudou em relação à `origin/dev`: `npm run test:affected`.

Helpers em `test/helpers/`:

- `db.ts`: `resetDb()` (esvazia todas as tabelas; use em `beforeEach`) e `asOwner(sql)`
  (consultas de preparação, ignoram RLS).
- `app.ts`: `buildTestApp()` (app pronta para `app.inject()`) e `login(user)` (cabeçalho
  `Authorization` com access token válido).
- `worker-db.ts`: `workerDb()`, o endereço do banco do processo atual.
- `factories.ts`: fábricas de dados, preenchidas pelas próximas issues.

## Estrutura

```
src/
  app.ts            buildApp(config): cria o Fastify, registra plugins e rotas (sem listen)
  server.ts         sobe o servidor e trata SIGTERM/SIGINT
  config.ts         variáveis de ambiente validadas com Zod
  db/               pool, withUserTx() e tradução de erros do PostgreSQL
  plugins/          auth, workspace, errors, request-id, security, rate-limit, openapi
  modules/<nome>/   routes.ts · schemas.ts · service.ts · repository.ts
  lib/              dinheiro (centavos) e datas
migrations/         SQL versionado (node-pg-migrate)
test/               testes de integração e helpers
```

Regra de lint: o pool (`src/db/pool.ts`) só pode ser importado em `src/db/**` e
`src/modules/auth/**`. O resto do código usa `withUserTx()`, que abre a transação com
`SET LOCAL app.user_id` para o RLS funcionar.
