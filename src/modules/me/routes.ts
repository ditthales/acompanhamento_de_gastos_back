// Registra as rotas no Fastify: papel mínimo, schemas e chamada ao serviço. Sem SQL.
import type { FastifyPluginCallback } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { withUserTx } from '../../db/tx.js';
import { errorResponses } from '../../lib/schemas.js';
import { resendVerification } from '../auth/email-verification.js';
import { User } from '../auth/schemas.js';
import { Me, UpdateMeBody } from './schemas.js';
import * as service from './service.js';

/** Rotas de `/v1/me` (BE-015, BE-016). */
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

  app.patch(
    '/v1/me',
    {
      schema: {
        summary: 'Alterar o usuário logado',
        description:
          'Muda nome, idioma, fuso e senha; todos os campos são opcionais e o e-mail não muda ' +
          'por aqui. O nome novo também vale para a pessoa "eu" de cada workspace em que o ' +
          'usuário é owner. Para trocar a senha, mande `current_password` e `new_password` ' +
          'juntos: senha atual errada devolve `401 INVALID_CREDENTIALS`, e a troca derruba as ' +
          'outras sessões (os refresh tokens delas param de valer), mantendo a atual.',
        tags: ['me'],
        body: UpdateMeBody,
        response: {
          200: User,
          ...errorResponses(400, 401, 409, 429),
        },
      },
    },
    (req) => service.updateMe(req.user, req.body),
  );

  app.post(
    '/v1/me/email/resend',
    {
      schema: {
        summary: 'Reenviar a confirmação do e-mail',
        description:
          'Manda outro link de confirmação e cancela o anterior. Limite de 1 por minuto (contando o ' +
          'do cadastro) e 5 reenvios em 24 horas: acima disso, `429 RATE_LIMITED`, com `Retry-After`. ' +
          'E-mail já confirmado: `204`, sem enviar.',
        tags: ['me'],
        response: {
          204: z.null().describe('Link a caminho, ou e-mail já confirmado.'),
          ...errorResponses(401, 429),
        },
      },
    },
    async (req, reply) => {
      await withUserTx(req.user.id, (tx) => resendVerification(tx, app.config.appUrl, req.user.id));
      return reply.code(204).send(null);
    },
  );

  done();
};
