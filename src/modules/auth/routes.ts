// Registra as rotas no Fastify: papel mínimo, schemas e chamada ao serviço. Sem SQL.
import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { errorResponses } from '../../lib/schemas.js';
import { AUTH_RATE_LIMIT, FORGOT_RATE_LIMIT } from '../../plugins/rate-limit.js';
import { ApiError } from '../../lib/errors.js';
import { dummyPasswordHash } from '../../lib/password.js';
import {
  AuthSession,
  BrowserAccounts,
  FetchHeaders,
  ForgotPasswordBody,
  LoginBody,
  LogoutBody,
  RefreshBody,
  RefreshSession,
  RegisterBody,
  Registration,
  ResetPasswordBody,
  VerifyEmailBody,
} from './schemas.js';
import { verifyEmail } from './email-verification.js';
import { requestPasswordReset, resetPassword } from './password-reset.js';
import * as service from './service.js';
import { clearRefreshCookie, readRefreshTokens, setRefreshCookie } from './session.js';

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

  // Pedidos de recuperação em andamento: a resposta não espera, mas o encerramento sim.
  const resetRequests = new Set<Promise<void>>();
  app.addHook('onClose', async () => {
    await Promise.all(resetRequests);
  });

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
      config: { public: true, demo: 'allowed', rateLimit: AUTH_RATE_LIMIT },
      schema: {
        summary: 'Criar conta',
        description:
          'Cria o usuário com workspace pessoal, a pessoa "eu" e as 14 categorias padrão, e já ' +
          'abre a sessão: devolve o access token e grava o refresh token no cookie ' +
          'da conta (`refresh_token_<id>`). Limite de 10 cadastros por minuto por IP. No modo `invite`, exige ' +
          '`invite_code`: ausente, usado, vencido ou de outro e-mail dá `403 ' +
          'REGISTRATION_NOT_ALLOWED`, sem dizer o motivo. No modo `closed`, sempre `403`. Manda ' +
          'um link para confirmar o e-mail, a não ser que o convite seja preso a ele: aí já sai ' +
          'confirmado.',
        tags: ['auth'],
        body: RegisterBody,
        response: {
          201: AuthSession,
          ...errorResponses(400, 403, 409, 429),
        },
      },
    },
    async (req, reply) => {
      const { body, session } = await service.register(
        deps,
        req.body,
        req.headers['user-agent'],
        readRefreshTokens(req.cookies),
      );
      setRefreshCookie(reply, app.config, session);
      return reply.code(201).send(body);
    },
  );

  app.post(
    '/v1/auth/login',
    {
      config: { public: true, demo: 'allowed', rateLimit: AUTH_RATE_LIMIT },
      schema: {
        summary: 'Entrar',
        description:
          'Entra com e-mail e senha. Devolve o access token e grava o refresh token no cookie ' +
          'da conta (`refresh_token_<id>`), sem mexer no das outras deste navegador; cada login abre uma sessão nova, sem derrubar as de outros ' +
          'navegadores. E-mail inexistente e senha errada têm a mesma resposta ' +
          '(`401 INVALID_CREDENTIALS`). Limites: 10 tentativas por minuto por IP e, depois de 5 ' +
          'falhas seguidas do mesmo e-mail, 15 minutos de bloqueio (`429`). Com ' +
          '5 outras contas neste navegador, `409 TOO_MANY_ACCOUNTS`, também no cadastro.',
        tags: ['auth'],
        body: LoginBody,
        response: {
          200: AuthSession,
          ...errorResponses(400, 401, 409, 429),
        },
      },
    },
    async (req, reply) => {
      const { body, session } = await service.login(
        { ...deps, lockout: app.loginLockout },
        req.body,
        req.headers['user-agent'],
        readRefreshTokens(req.cookies),
      );
      setRefreshCookie(reply, app.config, session);
      return reply.send(body);
    },
  );

  app.post(
    '/v1/auth/refresh',
    {
      config: { public: true, demo: 'allowed' },
      schema: {
        summary: 'Renovar a sessão',
        description:
          'Troca o refresh token do cookie da conta por um access token novo, sem pedir ' +
          'senha, e grava no cookie o próximo refresh token (rotação). Cada conta que entrou neste ' +
          'navegador tem o próprio cookie, e `user_id` diz de qual é a sessão; sem ele, vale o login ' +
          'mais recente. Uma recusa só apaga o cookie da conta pedida. O cookie antigo, ' +
          '`refresh_token`, ainda serve, e é trocado pelo da conta. Exige o ' +
          'cabeçalho `X-Requested-With: fetch`. A sessão continua terminando 30 dias depois do ' +
          'login, por mais que renove. Um refresh já usado que volta depois de 10 segundos é ' +
          'tratado como roubo: a sessão inteira é revogada. Cookie ausente, desconhecido, ' +
          'vencido ou revogado → `401 INVALID_REFRESH_TOKEN`.',
        tags: ['auth'],
        headers: FetchHeaders,
        body: RefreshBody,
        response: {
          200: RefreshSession,
          ...errorResponses(400, 401, 429),
        },
      },
    },
    async (req, reply) => {
      const result = await service.refresh(
        deps,
        readRefreshTokens(req.cookies),
        req.headers['user-agent'],
        req.body?.user_id,
      );
      if (result.kind === 'ok') setRefreshCookie(reply, app.config, result.session);
      for (const cookie of result.clear) clearRefreshCookie(reply, app.config, cookie);
      if (result.kind === 'invalid') throw new ApiError(401, 'INVALID_REFRESH_TOKEN');
      return reply.send(result.body);
    },
  );

  app.get(
    '/v1/auth/accounts',
    {
      config: { public: true },
      schema: {
        summary: 'Contas logadas neste navegador',
        description:
          'As contas com sessão válida neste navegador, por nome, para trocar de uma para a outra com ' +
          '`user_id` em `POST /v1/auth/refresh`. Não renova nem altera nenhuma. Exige o cabeçalho ' +
          '`X-Requested-With: fetch`.',
        tags: ['auth'],
        headers: FetchHeaders,
        response: { 200: BrowserAccounts, ...errorResponses(400, 429) },
      },
    },
    async (req, reply) => {
      reply.header('cache-control', 'no-store');
      return service.listAccounts(readRefreshTokens(req.cookies));
    },
  );

  app.post(
    '/v1/auth/logout',
    {
      config: { public: true, demo: 'allowed' },
      schema: {
        summary: 'Sair',
        description:
          'Encerra a sessão da conta `user_id` neste navegador (sem ele, a do login mais recente): ' +
          'revoga o refresh token (e os outros da mesma sessão) e apaga o cookie dela. As outras contas ' +
          'continuam, a não ser com `{ "all_accounts": true }`. Com `{ "all_sessions": true }`, ' +
          'encerra todas as sessões da conta, em todos os dispositivos (na conta de demonstração, só ' +
          'esta, porque ela é compartilhada). Exige o cabeçalho ' +
          '`X-Requested-With: fetch`. Sempre `204`, mesmo sem cookie ou com cookie inválido. ' +
          'Access tokens já emitidos continuam válidos até vencer (até 15 minutos).',
        tags: ['auth'],
        headers: FetchHeaders,
        body: LogoutBody,
        response: {
          204: z.null().describe('Sessão encerrada. `Set-Cookie` apaga o cookie dela.'),
          ...errorResponses(400, 429),
        },
      },
    },
    async (req, reply) => {
      const ended = await service.logout(readRefreshTokens(req.cookies), req.body ?? undefined);
      for (const cookie of ended) clearRefreshCookie(reply, app.config, cookie);
      return reply.code(204).send(null);
    },
  );

  app.post(
    '/v1/auth/password/forgot',
    {
      config: { public: true, demo: 'allowed', rateLimit: FORGOT_RATE_LIMIT },
      schema: {
        summary: 'Pedir a troca da senha',
        description:
          'Manda ao e-mail um link para criar outra senha, válido por 1 hora e de uso único; pedir ' +
          'outro cancela o anterior. Sempre `202`, no mesmo tempo, exista ou não a conta. Limites: ' +
          '10 pedidos por hora por IP (`429`) e 3 por hora por conta, acima dos quais a resposta ' +
          'continua `202`, sem envio. A conta de demonstração também não recebe.',
        tags: ['auth'],
        body: ForgotPasswordBody,
        response: {
          202: z.null().describe('Pedido recebido. Se houver conta, o e-mail sai em segundos.'),
          ...errorResponses(400, 429),
        },
      },
    },
    async (req, reply) => {
      const request = requestPasswordReset(app.config.appUrl, req.body.email)
        .catch((err: unknown) => req.log.error({ err }, 'o pedido de troca de senha falhou'))
        .finally(() => resetRequests.delete(request));
      resetRequests.add(request);
      // Com `null`, o corpo do 202 sairia como o texto "null" (no 204 o Fastify já não manda corpo).
      return reply.code(202).send(undefined as unknown as null);
    },
  );

  app.post(
    '/v1/auth/password/reset',
    {
      config: { public: true, demo: 'allowed', rateLimit: AUTH_RATE_LIMIT },
      schema: {
        summary: 'Trocar a senha pelo link',
        description:
          'Grava a senha nova, encerra **todas** as sessões, zera o bloqueio por falhas de login, ' +
          'confirma o e-mail e avisa por ele. Não abre sessão: a pessoa entra com a senha nova. Link desconhecido, ' +
          'usado, vencido ou trocado por um mais novo dá `400 INVALID_TOKEN`, sem dizer o motivo. ' +
          'Access tokens já emitidos continuam válidos até vencer (até 15 minutos). Limite de 10 ' +
          'tentativas por minuto por IP.',
        tags: ['auth'],
        body: ResetPasswordBody,
        response: {
          204: z.null().describe('Senha trocada.'),
          ...errorResponses(400, 429),
        },
      },
    },
    async (req, reply) => {
      await resetPassword(app.loginLockout, req.body, app.config.appUrl);
      return reply.code(204).send(null);
    },
  );

  app.post(
    '/v1/auth/email/verify',
    {
      config: { public: true, demo: 'allowed', rateLimit: AUTH_RATE_LIMIT },
      schema: {
        summary: 'Confirmar o e-mail',
        description:
          'Confirma o e-mail pelo link que chegou nele, sem precisar entrar. Repetir o link depois de ' +
          'confirmado também dá `204`. Link desconhecido, vencido (3 dias) ou trocado por um mais ' +
          'novo dá `400 INVALID_TOKEN`. Limite de 10 tentativas por minuto por IP.',
        tags: ['auth'],
        body: VerifyEmailBody,
        response: {
          204: z.null().describe('E-mail confirmado.'),
          ...errorResponses(400, 429),
        },
      },
    },
    async (req, reply) => {
      await verifyEmail(req.body.token);
      return reply.code(204).send(null);
    },
  );
};
