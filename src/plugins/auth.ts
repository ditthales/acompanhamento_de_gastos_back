import type { FastifyPluginCallback, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';
import type { Config } from '../config.js';
import { ApiError } from '../lib/errors.js';
import { createAccessTokens, type AccessTokens } from '../lib/jwt.js';
import { authenticateAgent } from '../modules/mcp/auth.js';

const BEARER = /^Bearer +(\S+) *$/i;

/**
 * Autenticação por access token (BE-006).
 *
 * **Protegido por padrão**: toda rota exige `Authorization: Bearer <token>`, a menos que
 * declare `config: { public: true }`. Esquecer a marcação deixa a rota protegida, nunca o
 * contrário. Rotas públicas: `GET /health`, `POST /v1/auth/{register,login,refresh,logout}` e
 * `/docs*`.
 *
 * Rota com `config: { auth: 'agent' }` (`/mcp`, BE-163) aceita só credencial de agente, conferida por
 * `authenticateAgent`. As outras não a aceitam.
 *
 * Coloca `request.user = { id, sessionId }` para as camadas seguintes. Usuário excluído continua com
 * token assinado: a recusa (`401 UNAUTHENTICATED`) acontece em `withUserTx`, na primeira
 * consulta ao banco.
 */
const authPlugin: FastifyPluginCallback<{ config: Config }> = (app, { config }, done) => {
  const tokens = createAccessTokens(config);
  app.decorate('accessTokens', tokens);
  // `null` até o hook preencher; nas rotas protegidas o tipo é sempre `{ id }`.
  app.decorateRequest('user', null as unknown as FastifyRequest['user']);

  app.decorateRequest('agent', null as unknown as FastifyRequest['agent']);

  app.addHook('onRequest', async (req, reply) => {
    // Rota inexistente: deixa o 404 NOT_FOUND responder (não há o que proteger).
    if (req.is404) return;
    if (req.routeOptions.config.public === true) return;
    if (req.routeOptions.config.auth === 'agent') {
      await authenticateAgent(req, reply, config.corsOrigins);
      return;
    }

    const match = BEARER.exec(req.headers.authorization ?? '');
    if (!match?.[1]) throw new ApiError(401, 'UNAUTHENTICATED');

    const { userId, sessionId } = await tokens.verify(match[1]);
    req.user = sessionId === undefined ? { id: userId } : { id: userId, sessionId };
  });

  done();
};

export default fp(authPlugin, { name: 'auth', fastify: '5.x' });

declare module 'fastify' {
  interface FastifyInstance {
    /** Assina e valida access tokens (BE-006). O login (BE-012) usa `sign`. */
    accessTokens: AccessTokens;
  }
  interface FastifyRequest {
    /**
     * Quem está chamando. Preenchido em toda rota protegida (BE-006). `sessionId` é a família
     * de refresh token da sessão que emitiu o access token (`sid`), quando ele tem uma.
     */
    user: { id: string; sessionId?: string };
  }
  interface FastifyContextConfig {
    /** Rota sem autenticação. Sem esta marcação, a rota é protegida (BE-006). */
    public?: boolean;
    /** `'agent'`: só credencial de agente de IA, em vez do access token do app (BE-163). */
    auth?: 'agent';
    /** Papel mínimo no workspace (BE-007). */
    minRole?: 'owner' | 'editor' | 'viewer';
  }
}
