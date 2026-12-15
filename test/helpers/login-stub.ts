import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ApiError } from '../../src/lib/errors.js';
import { normalizeEmail } from '../../src/modules/auth/lockout.js';
import { AUTH_RATE_LIMIT } from '../../src/plugins/rate-limit.js';

export const STUB_EMAIL = 'ana@exemplo.com';
export const STUB_PASSWORD = 'senha-super-secreta-123';

/**
 * `POST /v1/auth/login` de mentira, só para os testes do BE-010 (a rota de verdade é do BE-012).
 * Usa as mesmas peças que o login real vai usar: `AUTH_RATE_LIMIT` e `app.loginLockout`.
 * Registre antes de `app.ready()`.
 */
export function registerLoginStub(app: FastifyInstance) {
  app.post(
    '/v1/auth/login',
    {
      config: { public: true, rateLimit: AUTH_RATE_LIMIT },
      schema: {
        summary: 'Login (stub de teste)',
        tags: ['auth'],
        body: z.strictObject({ email: z.string(), password: z.string() }),
      },
    },
    (req, reply) => {
      const { email, password } = req.body as { email: string; password: string };
      const key = normalizeEmail(email);
      app.loginLockout.assertNotLocked(key);
      if (key !== STUB_EMAIL || password !== STUB_PASSWORD) {
        app.loginLockout.registerFailure(key);
        throw new ApiError(401, 'INVALID_CREDENTIALS');
      }
      app.loginLockout.registerSuccess(key);
      return reply
        .header('Set-Cookie', 'refresh_token=segredo-do-cookie; HttpOnly; Path=/v1/auth')
        .send({ access_token: 'token-de-acesso' });
    },
  );
}
