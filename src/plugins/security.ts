import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import type { FastifyPluginAsync } from 'fastify';
import fp from 'fastify-plugin';
import type { Config } from '../config.js';

/**
 * CORS e cabeçalhos de segurança (BE-010).
 *
 * Registrado **antes** do plugin de autenticação: o preflight (`OPTIONS`) é respondido pelo hook
 * `onRequest` do `@fastify/cors`, que precisa rodar antes do hook que exige o token, senão todo
 * preflight daria `401`.
 *
 * - CORS: só as origens de `CORS_ORIGINS`, com `credentials: true` (o cookie de refresh do
 *   BE-012/BE-013 depende disso). Origem fora da lista não recebe `Access-Control-Allow-Origin`.
 * - Helmet com os padrões, inclusive a CSP. A Swagger UI de `/docs` (`@fastify/swagger-ui` 6)
 *   não usa script inline e funciona com a CSP padrão (conferido no navegador, sem violação no
 *   console); `test/plugins/security.test.ts` falha se uma versão nova passar a usar.
 */
const securityPlugin: FastifyPluginAsync<{ config: Config }> = async (app, { config }) => {
  await app.register(cors, {
    origin: config.corsOrigins,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
    allowedHeaders: ['Authorization', 'Content-Type', 'X-Requested-With', 'X-Request-Id'],
    exposedHeaders: ['X-Request-Id', 'Location', 'Retry-After', 'Content-Disposition'],
    maxAge: 600,
  });

  await app.register(helmet);
};

export default fp(securityPlugin, { name: 'security', fastify: '5.x' });
