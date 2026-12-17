// Registra as rotas no Fastify: papel mínimo, schemas e chamada ao serviço. Sem SQL.
import type { FastifyPluginCallback } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { withUserTx } from '../../db/tx.js';
import { errorResponses } from '../../lib/schemas.js';
import { WorkspaceList } from './schemas.js';
import * as service from './service.js';

/** Rotas de `/v1/workspaces` (BE-020). */
export const workspaceRoutes: FastifyPluginCallback = (instance, _opts, done) => {
  const app = instance.withTypeProvider<ZodTypeProvider>();

  app.get(
    '/v1/workspaces',
    {
      schema: {
        summary: 'Listar workspaces',
        description:
          'Workspaces não arquivados em que o usuário logado é membro, com o papel dele em ' +
          'cada um, do mais antigo ao mais novo. No MVP cada usuário tem um só.',
        tags: ['workspaces'],
        response: {
          200: WorkspaceList,
          ...errorResponses(401, 429),
        },
      },
    },
    (req) => withUserTx(req.user.id, (tx) => service.listWorkspaces(tx)),
  );

  done();
};
