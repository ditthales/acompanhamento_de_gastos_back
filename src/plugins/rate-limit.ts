import rateLimit, { type RateLimitOptions } from '@fastify/rate-limit';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';
import { ApiError } from '../lib/errors.js';
import { LoginLockout } from '../modules/auth/lockout.js';

/** Limite global: requisições por minuto por usuário (ou por IP, nas rotas públicas). */
export const GLOBAL_RATE_LIMIT_MAX = 300;

/**
 * Limite de `POST /v1/auth/login`, `/register` e `/password/reset` e de `POST /v1/client-errors`: 10 por
 * minuto por IP, contado no `onRequest` (antes de validar o corpo e de tocar no banco). Use na rota:
 *
 * ```ts
 * app.post('/v1/auth/login', { config: { public: true, rateLimit: AUTH_RATE_LIMIT }, … }, …);
 * ```
 *
 * Cada rota que usa esta configuração tem o próprio contador.
 */
export const AUTH_RATE_LIMIT = {
  max: 10,
  timeWindow: '1 minute',
  hook: 'onRequest',
  keyGenerator: (req: FastifyRequest) => `ip:${req.ip}`,
} satisfies RateLimitOptions;

/** Limite de `POST /v1/auth/password/forgot` (BE-147): 10 por hora por IP. */
export const FORGOT_RATE_LIMIT = { ...AUTH_RATE_LIMIT, timeWindow: '1 hour' };

/**
 * Limite de requisições (BE-010), com `@fastify/rate-limit`.
 *
 * - **Global**: 300 por minuto por usuário. Roda no `preHandler`, depois da autenticação, então
 *   `request.user` já existe; em rota pública a chave é o IP. Rota com
 *   `config: { rateLimit: false }` fica de fora (o `/health`).
 * - **Login e cadastro**: `AUTH_RATE_LIMIT` na rota (10 por minuto por IP).
 * - **Falhas seguidas por e-mail**: `app.loginLockout` (`src/modules/auth/lockout.ts`).
 *
 * Estourou: `429 RATE_LIMITED` no formato do BE-005, com `details: [{ issue: 'retry_after',
 * seconds }]` e o cabeçalho `Retry-After`.
 *
 * Precisa vir antes das rotas: o plugin aplica o limite no `onRoute`. Contadores em memória
 * (uma instância só; ver README).
 */
const rateLimitPlugin: FastifyPluginAsync = async (app) => {
  app.decorate('loginLockout', new LoginLockout());

  await app.register(rateLimit, {
    global: true,
    max: GLOBAL_RATE_LIMIT_MAX,
    timeWindow: '1 minute',
    hook: 'preHandler',
    keyGenerator: (req) => (req.user ? `user:${req.user.id}` : `ip:${req.ip}`),
    errorResponseBuilder: (_req, ctx) =>
      new ApiError(429, 'RATE_LIMITED', undefined, [
        { issue: 'retry_after', seconds: Math.ceil(ctx.ttl / 1000) },
      ]),
  });
};

export default fp(rateLimitPlugin, {
  name: 'rate-limit',
  fastify: '5.x',
  dependencies: ['auth'],
});

declare module 'fastify' {
  interface FastifyInstance {
    /** Bloqueio por falhas seguidas de login do mesmo e-mail (BE-010). O login (BE-012) usa. */
    loginLockout: LoginLockout;
  }
}
