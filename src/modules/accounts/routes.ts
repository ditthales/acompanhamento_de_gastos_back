// Registra as rotas no Fastify: papel mínimo, schemas e chamada ao serviço. Sem SQL.
import type { FastifyPluginCallback } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { created } from '../../lib/http.js';
import { errorResponses, WsIdParams, WsParams } from '../../lib/schemas.js';
import { withWorkspace } from '../../plugins/workspace.js';
import { Account, AccountList, CreateAccountBody, ListAccountsQuery } from './schemas.js';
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
          'cria a fatura dele em cada um (fechamento pelo `closing_day`, vencimento pelo ' +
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

  done();
};
