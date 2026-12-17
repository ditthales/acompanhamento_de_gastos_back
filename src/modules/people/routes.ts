// Registra as rotas no Fastify: papel mínimo, schemas e chamada ao serviço. Sem SQL.
import type { FastifyPluginCallback } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { errorResponses, WsParams } from '../../lib/schemas.js';
import { withWorkspace } from '../../plugins/workspace.js';
import { ListPeopleQuery, PersonList } from './schemas.js';
import * as service from './service.js';

/** Rotas de `{ws}/people` (BE-023). */
export const peopleRoutes: FastifyPluginCallback = (instance, _opts, done) => {
  const app = instance.withTypeProvider<ZodTypeProvider>();

  app.get(
    '/v1/workspaces/:workspaceId/people',
    {
      config: { minRole: 'viewer' },
      schema: {
        summary: 'Listar pessoas',
        description:
          'Pessoas do workspace, incluindo "eu" (sempre a primeira), com o saldo total de cada ' +
          'uma em todos os ciclos (`balance_cents`). As demais vêm em ordem alfabética. ' +
          'Arquivadas ficam de fora, a menos que `include_archived=true`.',
        tags: ['people'],
        params: WsParams,
        querystring: ListPeopleQuery,
        response: {
          200: PersonList,
          ...errorResponses(400, 401, 404, 429),
        },
      },
    },
    (req) => withWorkspace(req, ({ tx, ws }) => service.listPeople(tx, ws.id, req.query)),
  );

  done();
};
