// Registra as rotas no Fastify: papel mínimo, schemas e chamada ao serviço. Sem SQL.
import type { FastifyPluginCallback } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { errorResponses, WsParams } from '../../lib/schemas.js';
import { withWorkspace } from '../../plugins/workspace.js';
import { AccountList, ListAccountsQuery } from './schemas.js';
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

  done();
};
