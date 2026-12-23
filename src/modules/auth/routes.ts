// Registra as rotas no Fastify: papel mínimo, schemas e chamada ao serviço. Sem SQL.
import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { errorResponses } from '../../lib/schemas.js';
import { AUTH_RATE_LIMIT } from '../../plugins/rate-limit.js';
import { ApiError } from '../../lib/errors.js';
import { dummyPasswordHash } from '../../lib/password.js';
import {
  AuthSession,
  FetchHeaders,
  LoginBody,
  LogoutBody,
  RefreshSession,
  RegisterBody,
  Registration,
} from './schemas.js';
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

  app.get(
    '/v1/auth/registration',
    {
      config: { public: true },
      schema: {
        summary: 'Quem pode criar conta',
        description:
          'Para o front decidir o que mostrar na tela de cadastro (`REGISTRATION_MODE`).',
        tags: ['auth'],
        response: { 200: Registration, ...errorResponses(429) },
      },
    },
    () => ({ mode: app.config.registrationMode }),
  );

  app.post(
    '/v1/auth/register',
    {
      config: { public: true, rateLimit: AUTH_RATE_LIMIT },
      schema: {
        summary: 'Criar conta',
        description:
          'Cria o usuário com workspace pessoal, a pessoa "eu" e as 14 categorias padrão, e já ' +
          'abre a sessão: devolve o access token e grava o refresh token no cookie ' +
          '`refresh_token`. Limite de 10 cadastros por minuto por IP. No modo `invite`, exige ' +
          '`invite_code`: ausente, usado, vencido ou de outro e-mail dá `403 ' +
          'REGISTRATION_NOT_ALLOWED`, sem dizer o motivo. No modo `closed`, sempre `403`.',
        tags: ['auth'],
        body: RegisterBody,
        response: {
          201: AuthSession,
          ...errorResponses(400, 403, 409, 429),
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

  app.post(
    '/v1/auth/logout',
    {
      config: { public: true },
      schema: {
        summary: 'Sair',
        description:
          'Encerra a sessão deste navegador: revoga o refresh token do cookie `refresh_token` ' +
          '(e os outros da mesma sessão) e apaga o cookie. Com `{ "all_sessions": true }`, ' +
          'encerra todas as sessões do usuário, em todos os dispositivos. Exige o cabeçalho ' +
          '`X-Requested-With: fetch`. Sempre `204`, mesmo sem cookie ou com cookie inválido. ' +
          'Access tokens já emitidos continuam válidos até vencer (até 15 minutos).',
        tags: ['auth'],
        headers: FetchHeaders,
        body: LogoutBody,
        response: {
          204: z.null().describe('Sessão encerrada. `Set-Cookie` apaga o `refresh_token`.'),
          ...errorResponses(400, 429),
        },
      },
    },
    async (req, reply) => {
      await service.logout(req.cookies[REFRESH_COOKIE], req.body?.all_sessions ?? false);
      clearRefreshCookie(reply, app.config);
      return reply.code(204).send(null);
    },
  );
};
