import type { FastifyPluginCallback } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { ApiError } from '../../lib/errors.js';
import { errorResponses } from '../../lib/schemas.js';
import { scrubRoute, scrubText } from '../../lib/scrub.js';
import { AUTH_RATE_LIMIT } from '../../plugins/rate-limit.js';
import { ClientErrorBody } from './schemas.js';

const BODY_LIMIT = 8 * 1024;

/**
 * `POST /v1/client-errors` (BE-144): erro do navegador, só para o log. Público, porque também pode
 * acontecer antes do login.
 *
 * Responde `204` até para o que descarta (corpo grande demais, inválido, acima do limite): quem chama
 * já está tratando um erro e não teria o que fazer com outro.
 */
export const clientErrorRoutes: FastifyPluginCallback = (instance, _opts, done) => {
  const app = instance.withTypeProvider<ZodTypeProvider>();

  app.post(
    '/v1/client-errors',
    {
      bodyLimit: BODY_LIMIT,
      config: { public: true, demo: 'allowed', rateLimit: AUTH_RATE_LIMIT },
      schema: {
        summary: 'Registrar erro do navegador',
        description:
          'Vai só para o log. Responde sempre `204`, mesmo quando descarta: corpo acima de 8 KB, ' +
          'corpo inválido ou mais de 10 por minuto por IP. O front deve cortar a pilha para caber.',
        tags: ['client-errors'],
        body: ClientErrorBody,
        response: {
          204: z.null().describe('Recebido.'),
          ...errorResponses(500),
        },
      },
      errorHandler: (error, req, reply) => {
        const status = error instanceof ApiError ? error.status : (error.statusCode ?? 500);
        if (status >= 500) throw error;
        // Acima do limite não loga: seria um jeito de encher o disco.
        if (status !== 429) req.log.warn({ code: error.code }, 'erro do app descartado');
        void reply.code(204).send(null);
      },
    },
    async (req, reply) => {
      const { message, stack, route, release, request_id } = req.body;
      req.log.warn(
        {
          client_error: {
            message: scrubText(message),
            stack: stack === undefined ? undefined : scrubText(stack),
            route: route === undefined ? undefined : scrubRoute(route),
            release: release === undefined ? undefined : scrubText(release),
            request_id,
          },
        },
        'erro no app',
      );
      return reply.code(204).send(null);
    },
  );

  done();
};
