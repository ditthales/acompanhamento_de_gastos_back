// Registra as rotas no Fastify: papel mínimo, schemas e chamada ao serviço. Sem SQL.
import type { FastifyPluginCallback } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { errorResponses, WsParams } from '../../lib/schemas.js';
import { withWorkspace } from '../../plugins/workspace.js';
import { CycleList, ListCyclesQuery } from './schemas.js';
import * as service from './service.js';

/** Rotas de `{ws}/cycles` (BE-050 em diante). */
export const cycleRoutes: FastifyPluginCallback = (instance, _opts, done) => {
  const app = instance.withTypeProvider<ZodTypeProvider>();

  app.get(
    '/v1/workspaces/:workspaceId/cycles',
    {
      config: { minRole: 'viewer' },
      schema: {
        summary: 'Listar ciclos',
        description:
          'Ciclos do workspace (as abas mensais), do mais novo para o mais antigo ' +
          '(`reference_month` decrescente). Filtros: `status` (aceita vários), `from` e `to` ' +
          '(mês de referência, dia 1, inclusive) e `limit` (padrão 24, máximo 120). Não há ' +
          'cursor: para ver ciclos mais antigos, peça de novo com `to` = mês anterior ao último ' +
          'recebido.',
        tags: ['cycles'],
        params: WsParams,
        querystring: ListCyclesQuery,
        response: {
          200: CycleList,
          ...errorResponses(400, 401, 404, 429),
        },
      },
    },
    (req) => withWorkspace(req, ({ tx, ws }) => service.listCycles(tx, ws.id, req.query)),
  );

  done();
};
