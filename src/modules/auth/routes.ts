// Registra as rotas no Fastify: papel mínimo, schemas e chamada ao serviço. Sem SQL.
import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { errorResponses } from '../../lib/schemas.js';
import { AUTH_RATE_LIMIT } from '../../plugins/rate-limit.js';
import { ApiError } from '../../lib/errors.js';
import { dummyPasswordHash } from '../../lib/password.js';
import { AuthSession, FetchHeaders, LoginBody, RefreshSession, RegisterBody } from './schemas.js';
import * as service from './service.js';
import { clearRefreshCookie, REFRESH_COOKIE, setRefreshCookie } from './session.js';

/**
 * Rotas de `/v1/auth` (BE-011 a BE-014). Públicas, sem `withUserTx`: só tocam `users`,
 * `auth_credentials` e `refresh_tokens` (sem RLS) e `bootstrap_user()`, via `withAnonTx`.
 */
export const authRoutes: FastifyPluginAsync = async (instance) => {
  const app = instance.withTypeProvider<ZodTypeProvider>();
  const deps = { config: app.config, accessTokens: app.accessTokens };

  // Hash falso do login, calculado no boot: a primeira tentativa com e-mail inexistente não
  // fica mais lenta que as outras (BE-012).
  await dummyPasswordHash();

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

  app.post(
    '/v1/auth/login',
    {
      config: { public: true, rateLimit: AUTH_RATE_LIMIT },
      schema: {
        summary: 'Entrar',
        description:
          'Entra com e-mail e senha. Devolve o access token e grava o refresh token no cookie ' +
          '`refresh_token`; cada login abre uma sessão nova, sem derrubar as de outros ' +
          'navegadores. E-mail inexistente e senha errada têm a mesma resposta ' +
          '(`401 INVALID_CREDENTIALS`). Limites: 10 tentativas por minuto por IP e, depois de 5 ' +
          'falhas seguidas do mesmo e-mail, 15 minutos de bloqueio (`429`).',
        tags: ['auth'],
        body: LoginBody,
        response: {
          200: AuthSession,
          ...errorResponses(400, 401, 429),
        },
      },
    },
    async (req, reply) => {
      const { body, session } = await service.login(
        { ...deps, lockout: app.loginLockout },
        req.body,
        req.headers['user-agent'],
      );
      setRefreshCookie(reply, app.config, session.refreshToken, session.expiresAt);
      return reply.send(body);
    },
  );

  app.post(
    '/v1/auth/refresh',
    {
      config: { public: true },
      schema: {
        summary: 'Renovar a sessão',
        description:
          'Troca o refresh token do cookie `refresh_token` por um access token novo, sem pedir ' +
          'senha, e grava no cookie o próximo refresh token (rotação). Corpo vazio; exige o ' +
          'cabeçalho `X-Requested-With: fetch`. A sessão continua terminando 30 dias depois do ' +
          'login, por mais que renove. Um refresh já usado que volta depois de 10 segundos é ' +
          'tratado como roubo: a sessão inteira é revogada. Cookie ausente, desconhecido, ' +
          'vencido ou revogado → `401 INVALID_REFRESH_TOKEN`, e o cookie é apagado.',
        tags: ['auth'],
        headers: FetchHeaders,
        response: {
          200: RefreshSession,
          ...errorResponses(400, 401, 429),
        },
      },
    },
    async (req, reply) => {
      const result = await service.refresh(
        deps,
        req.cookies[REFRESH_COOKIE],
        req.headers['user-agent'],
      );
      if (result.kind === 'invalid') {
        clearRefreshCookie(reply, app.config);
        throw new ApiError(401, 'INVALID_REFRESH_TOKEN');
      }
      setRefreshCookie(reply, app.config, result.session.refreshToken, result.session.expiresAt);
      return reply.send(result.body);
    },
  );
};
