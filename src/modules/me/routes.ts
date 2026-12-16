// Registra as rotas no Fastify: papel mínimo, schemas e chamada ao serviço. Sem SQL.
import type { FastifyPluginCallback } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { withUserTx } from '../../db/tx.js';
import { errorResponses } from '../../lib/schemas.js';
import { Me } from './schemas.js';
import * as service from './service.js';

/** Rotas de `/v1/me` (BE-015; BE-016 entra aqui). */
export const meRoutes: FastifyPluginCallback = (instance, _opts, done) => {
  const app = instance.withTypeProvider<ZodTypeProvider>();

  app.get(
    '/v1/me',
    {
      schema: {
        summary: 'Usuário logado',
        description:
          'Dados do usuário logado e os workspaces não arquivados em que ele é membro, com o ' +
          'papel em cada um. O frontend chama ao iniciar.',
        tags: ['me'],
        response: {
          200: Me,
          ...errorResponses(401, 429),
        },
      },
    },
    (req) => withUserTx(req.user.id, (tx) => service.getMe(tx)),
  );

  done();
};
