// Registra as rotas no Fastify: papel mínimo, schemas e chamada ao serviço. Sem SQL.
import type { FastifyPluginCallback } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { withUserTx } from '../../db/tx.js';
import { errorResponses } from '../../lib/schemas.js';
import { resendVerification } from '../auth/email-verification.js';
import { User } from '../auth/schemas.js';
import { clearRefreshCookie, refreshCookieName } from '../auth/session.js';
import { DeleteMeBody, Me, UpdateMeBody } from './schemas.js';
import * as service from './service.js';

/** Rotas de `/v1/me` (BE-015, BE-016, BE-148, BE-150). */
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
      config: { demo: 'blocked' },
      schema: {
        summary: 'Alterar o usuário logado',
        description:
          'Muda nome, idioma, fuso, espaço padrão e senha; todos os campos são opcionais e o e-mail ' +
          'não muda por aqui. O nome novo também vale para a pessoa "eu" de cada workspace que o ' +
          'usuário criou. Espaço padrão arquivado, ou de que ele não é membro: `422 ' +
          'INVALID_REFERENCE`. Para trocar a senha, mande `current_password` e `new_password` ' +
          'juntos: senha atual errada devolve `401 INVALID_CREDENTIALS`, e a troca derruba as ' +
          'outras sessões (os refresh tokens delas param de valer), mantendo a atual. Na conta de demonstração, `403 DEMO_ACCOUNT`.',
        tags: ['me'],
        body: UpdateMeBody,
        response: {
          200: User,
          ...errorResponses(400, 401, 403, 409, 422, 429),
        },
      },
    },
    (req) => service.updateMe(req.user, req.body),
  );

  app.delete(
    '/v1/me',
    {
      config: { demo: 'blocked' },
      schema: {
        summary: 'Excluir a própria conta',
        description:
          'Pede a senha atual. Na hora, encerra todas as sessões (os access tokens já emitidos ' +
          'também param), arquiva os espaços em que a pessoa é a única dona e avisa por e-mail. ' +
          'Durante 30 dias, quem administra o servidor consegue desfazer, e o e-mail continua ' +
          'ocupado; depois, os dados são apagados de vez. Senha errada dá `401 ' +
          'INVALID_CREDENTIALS` e conta para o bloqueio do login (`429`). Espaço com outros membros ' +
          'e sem outro dono dá `409 LAST_OWNER`, com o `workspace_id` e o `name` de cada um em ' +
          '`details`. Na conta de demonstração, `403 DEMO_ACCOUNT`.',
        tags: ['me'],
        body: DeleteMeBody,
        response: {
          204: z.null().describe('Conta excluída. `Set-Cookie` apaga o cookie da sessão.'),
          ...errorResponses(400, 401, 403, 409, 429),
        },
      },
    },
    async (req, reply) => {
      await service.deleteMe(app.loginLockout, req.user.id, req.body.password);
      clearRefreshCookie(reply, app.config, refreshCookieName(req.user.id));
      return reply.code(204).send(null);
    },
  );

  app.post(
    '/v1/me/email/resend',
    {
      config: { demo: 'blocked' },
      schema: {
        summary: 'Reenviar a confirmação do e-mail',
        description:
          'Manda outro link de confirmação e cancela o anterior. Limite de 1 por minuto (contando o ' +
          'do cadastro) e 5 reenvios em 24 horas: acima disso, `429 RATE_LIMITED`, com `Retry-After`. ' +
          'E-mail já confirmado: `204`, sem enviar. Na conta de demonstração, `403 DEMO_ACCOUNT`.',
        tags: ['me'],
        response: {
          204: z.null().describe('Link a caminho, ou e-mail já confirmado.'),
          ...errorResponses(401, 403, 429),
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
