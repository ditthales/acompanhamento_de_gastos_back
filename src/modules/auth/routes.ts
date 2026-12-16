// Registra as rotas no Fastify: papel mínimo, schemas e chamada ao serviço. Sem SQL.
import type { FastifyPluginCallback } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { errorResponses } from '../../lib/schemas.js';
import { AUTH_RATE_LIMIT } from '../../plugins/rate-limit.js';
import { AuthSession, RegisterBody } from './schemas.js';
import * as service from './service.js';
import { setRefreshCookie } from './session.js';

/**
 * Rotas de `/v1/auth` (BE-011 a BE-014). Públicas, sem `withUserTx`: só tocam `users`,
 * `auth_credentials` e `refresh_tokens` (sem RLS) e `bootstrap_user()`, via `withAnonTx`.
 */
export const authRoutes: FastifyPluginCallback = (instance, _opts, done) => {
  const app = instance.withTypeProvider<ZodTypeProvider>();
  const deps = { config: app.config, accessTokens: app.accessTokens };

  app.post(
    '/v1/auth/register',
    {
      config: { public: true, rateLimit: AUTH_RATE_LIMIT },
      schema: {
        summary: 'Criar conta',
        description:
          'Cria o usuário com workspace pessoal, a pessoa "eu" e as 14 categorias padrão, e já ' +
          'abre a sessão: devolve o access token e grava o refresh token no cookie ' +
          '`refresh_token`. Limite de 10 cadastros por minuto por IP.',
        tags: ['auth'],
        body: RegisterBody,
        response: {
          201: AuthSession,
          ...errorResponses(400, 409, 429),
        },
      },
    },
    async (req, reply) => {
      const { body, session } = await service.register(deps, req.body, req.headers['user-agent']);
      setRefreshCookie(reply, app.config, session.refreshToken, session.expiresAt);
      return reply.code(201).send(body);
    },
  );

  done();
};
