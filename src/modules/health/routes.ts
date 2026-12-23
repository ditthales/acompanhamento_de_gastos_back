import type { FastifyPluginCallback } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { pingDb } from '../../db/health.js';
import { BUILD_VERSION } from '../../lib/version.js';

const Health = z.object({
  status: z.enum(['ok', 'degraded']),
  db: z.enum(['ok', 'error']),
  version: z.string(),
});

/**
 * `GET /health` (BE-008): diz se a API e o banco estão de pé, para o healthcheck do deploy e o
 * monitoramento externo. Público, sem `withUserTx` (usa o pool direto via `pingDb`), com log de
 * acesso em `debug` e fora do limite de requisições (BE-010).
 */
export const healthRoutes: FastifyPluginCallback = (instance, _opts, done) => {
  const app = instance.withTypeProvider<ZodTypeProvider>();

  app.get(
    '/health',
    {
      config: { public: true, accessLog: 'debug', rateLimit: false },
      schema: {
        summary: 'Saúde da API e do banco',
        description:
          'Usado pelo healthcheck do container e por monitoramento externo. Faz `SELECT 1` no ' +
          'banco com timeout de 1 s e responde em até ~1 s mesmo com o banco fora.',
        tags: ['health'],
        response: {
          200: Health.meta({
            description: 'API e banco de pé.',
            examples: [{ status: 'ok', db: 'ok', version: '0.1.0+3f48a2bb616c' }],
          }),
          503: Health.meta({
            description: 'Banco fora ou lento demais (mais de 1 s).',
            examples: [{ status: 'degraded', db: 'error', version: '0.1.0+3f48a2bb616c' }],
          }),
        },
      },
    },
    async (_req, reply) => {
      const db = await pingDb();
      if (db === 'ok') return reply.code(200).send({ status: 'ok', db, version: BUILD_VERSION });
      return reply.code(503).send({ status: 'degraded', db, version: BUILD_VERSION });
    },
  );

  done();
};
