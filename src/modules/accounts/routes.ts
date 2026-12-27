// Registra as rotas no Fastify: papel mínimo, schemas e chamada ao serviço. Sem SQL.
import type { FastifyPluginCallback } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { created } from '../../lib/http.js';
import { errorResponses, WsIdParams, WsParams } from '../../lib/schemas.js';
import { withWorkspace } from '../../plugins/workspace.js';
import {
  Account,
  AccountList,
  CreateAccountBody,
  ListAccountsQuery,
  UpdateAccountBody,
} from './schemas.js';
import * as service from './service.js';

/** Rotas de `{ws}/accounts` (BE-030 a BE-034). */
export const accountRoutes: FastifyPluginCallback = (instance, _opts, done) => {
  const app = instance.withTypeProvider<ZodTypeProvider>();

  app.get(
    '/v1/workspaces/:workspaceId/accounts',
    {
      config: { minRole: 'viewer' },
      schema: {
        summary: 'Listar contas',
        description:
          'Contas, cartões e credores do workspace, usados em todos os seletores de conta. ' +
          'Ordenados por `sort_order` e depois por nome, sem diferenciar maiúsculas. ' +
          '`kind` filtra por tipo e aceita vários (`kind=credit_card&kind=loan`). ' +
          'Arquivadas ficam de fora, a menos que `include_archived=true`.',
        tags: ['accounts'],
        params: WsParams,
        querystring: ListAccountsQuery,
        response: {
          200: AccountList,
          ...errorResponses(400, 401, 404, 429),
        },
      },
    },
    (req) => withWorkspace(req, ({ tx, ws }) => service.listAccounts(tx, ws.id, req.query)),
  );

  app.post(
    '/v1/workspaces/:workspaceId/accounts',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Cadastrar conta',
        description:
          'Cadastra um cartão, conta ou credor. O nome é único entre as contas não arquivadas, ' +
          'sem diferenciar maiúsculas (`409 DUPLICATE_NAME`). Cartão (`credit_card`) exige ' +
          '`due_day` (`400 VALIDATION_ERROR`). Se for cartão e houver ciclo `open` ou `planned`, ' +
          'cria a fatura dele em cada um (o vencimento cai dentro do ciclo, pelo ' +
          '`due_day`), para que o cartão já apareça no checklist do ciclo com valor 0. ' +
          'Devolve `201` com o cabeçalho `Location`.',
        tags: ['accounts'],
        params: WsParams,
        body: CreateAccountBody,
        response: {
          201: Account,
          ...errorResponses(400, 401, 403, 404, 409, 429),
        },
      },
    },
    async (req, reply) => {
      const account = await withWorkspace(req, ({ tx, ws }) =>
        service.createAccount(tx, ws.id, req.body),
      );
      return created(
        reply,
        `/v1/workspaces/${req.params.workspaceId}/accounts/${account.id}`,
        account,
      );
    },
  );

  app.get(
    '/v1/workspaces/:workspaceId/accounts/:id',
    {
      config: { minRole: 'viewer' },
      schema: {
        summary: 'Detalhar conta',
        description:
          'Uma conta, cartão ou credor do workspace, usado na tela de edição. Contas arquivadas ' +
          'também são devolvidas, com `archived_at` preenchido. Conta inexistente ou de outro ' +
          'workspace → `404 NOT_FOUND`.',
        tags: ['accounts'],
        params: WsIdParams,
        response: {
          200: Account,
          ...errorResponses(400, 401, 404, 429),
        },
      },
    },
    (req) => withWorkspace(req, ({ tx, ws }) => service.getAccount(tx, ws.id, req.params.id)),
  );

  app.patch(
    '/v1/workspaces/:workspaceId/accounts/:id',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Editar conta',
        description:
          'Edita uma conta, cartão ou credor, ou a desarquiva (`"archived": false`). Só os campos ' +
          'enviados mudam (`null` apaga um opcional); `{}` devolve a conta como está. Cartão ' +
          'precisa de `due_day` no resultado (`400 VALIDATION_ERROR`). Trocar `kind` de ou para ' +
          '`credit_card` só é permitido se a conta não tiver lançamentos (`422 BUSINESS_RULE`, ' +
          '`issue: "account_has_transactions"`) nem fatura fechada num ciclo não fechado ' +
          '(`account_has_closed_statements`), e a conta de um recorrente de receita não pode ' +
          'virar cartão (`account_has_recurring_income`, com `recurring_template_ids`); a conta que vira cartão ganha fatura nos ciclos ' +
          '`open`/`planned`, e a que deixa de ser perde as faturas dos ciclos não fechados. ' +
          'Mudar `closing_day`/`due_day` de um cartão recalcula `closing_date`/`due_date` das ' +
          'faturas não pagas de ciclos não fechados. Nome repetido entre as ativas, ao renomear ' +
          'ou ao desarquivar, dá `409 DUPLICATE_NAME`. Arquivar é pelo `DELETE` ' +
          '(`archived: true` dá `400`).',
        tags: ['accounts'],
        params: WsIdParams,
        body: UpdateAccountBody,
        response: {
          200: Account,
          ...errorResponses(400, 401, 403, 404, 409, 422, 429),
        },
      },
    },
    (req) =>
      withWorkspace(req, ({ tx, ws }) => service.updateAccount(tx, ws.id, req.params.id, req.body)),
  );

  app.delete(
    '/v1/workspaces/:workspaceId/accounts/:id',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Arquivar conta',
        description:
          'Arquiva a conta: ela some das listas e dos seletores, mas os lançamentos antigos ' +
          'continuam apontando para ela. Devolve `204`; arquivar de novo também dá `204`. Não ' +
          'arquiva se algo futuro depende da conta, a partir do mês do ciclo aberto (ou do mês ' +
          'corrente, sem ciclo aberto): parcelamento não cancelado com parcelas futuras ' +
          '(`422 BUSINESS_RULE`, `issue: "account_has_active_installments"`, com ' +
          '`installment_plan_ids`) ou recorrente ativo (`422`, ' +
          '`issue: "account_has_active_recurring"`, com `recurring_template_ids`). As faturas ' +
          'sem lançamentos da conta em ciclos `planned` são apagadas. Desarquivar é pelo ' +
          '`PATCH` (`"archived": false`).',
        tags: ['accounts'],
        params: WsIdParams,
        response: {
          204: z.null().describe('Conta arquivada.'),
          ...errorResponses(400, 401, 403, 404, 409, 422, 429),
        },
      },
    },
    async (req, reply) => {
      await withWorkspace(req, ({ tx, ws }) => service.archiveAccount(tx, ws.id, req.params.id));
      return reply.code(204).send(null);
    },
  );

  done();
};
