// Registra as rotas no Fastify. As de fora de /v1 seguem o OAuth, e não as convenções da API.
import type { FastifyPluginCallback, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { errorResponses, WsParams } from '../../lib/schemas.js';
import { AUTH_RATE_LIMIT } from '../../plugins/rate-limit.js';
import { authorizationServerMetadata, protectedResourceMetadata } from './metadata.js';
import { ConsentBody, ConsentResult, OAuthRequest, OAuthRequestParams } from './schemas.js';
import * as service from './service.js';
import { tokenRoutes } from './token-routes.js';

/** Cada pedido pode baixar um documento de fora, então o limite é por IP e baixo. */
const AUTHORIZE_RATE_LIMIT = { ...AUTH_RATE_LIMIT, max: 30 };

/** Autorização de agentes de IA por OAuth (BE-165). */
export const oauthRoutes: FastifyPluginCallback = (instance, _opts, done) => {
  instance.register(tokenRoutes);
  const app = instance.withTypeProvider<ZodTypeProvider>();

  app.get(
    '/.well-known/oauth-authorization-server',
    { config: { public: true }, schema: { hide: true } },
    () => authorizationServerMetadata(app.config),
  );

  app.get(
    '/.well-known/oauth-protected-resource/mcp/workspaces/:workspaceId',
    { config: { public: true }, schema: { hide: true, params: WsParams } },
    (req) => protectedResourceMetadata(app.config, req.params.workspaceId),
  );

  app.get(
    '/oauth/authorize',
    { config: { public: true, rateLimit: AUTHORIZE_RATE_LIMIT }, schema: { hide: true } },
    async (req: FastifyRequest, reply) => {
      const outcome = await service.authorize(app.config, req.query as Record<string, unknown>);
      reply.header('cache-control', 'no-store');
      if ('redirect' in outcome) return reply.redirect(outcome.redirect);
      return reply.code(400).type('text/html; charset=utf-8').send(problemPage(outcome.problem));
    },
  );

  app.get(
    '/v1/oauth/requests/:id',
    {
      schema: {
        summary: 'Ver um pedido de acesso de agente',
        description:
          'O que a tela de autorização mostra: quem pede, qual espaço e o que poderá ler. O pedido ' +
          'nasce em `/oauth/authorize` e vale 10 minutos; vencido, respondido ou inexistente dá ' +
          '`404 NOT_FOUND`. Quem não é membro do espaço recebe `404 WORKSPACE_NOT_FOUND`; `viewer`, ' +
          '`403`.',
        tags: ['agents'],
        params: OAuthRequestParams,
        response: { 200: OAuthRequest, ...errorResponses(400, 401, 403, 404, 409, 429) },
      },
    },
    (req) => service.getRequest(app.config, req.user.id, req.params.id),
  );

  app.post(
    '/v1/oauth/consent',
    {
      config: { demo: 'blocked' },
      schema: {
        summary: 'Autorizar ou recusar um agente',
        description:
          'Responde ao pedido, uma vez só, e devolve para onde mandar o navegador. Ao autorizar, a ' +
          'volta leva um código que o aplicativo troca por acesso em até 60 segundos. Ao recusar, ' +
          'leva `error=access_denied`. Autorizar exige papel `editor` no espaço; com 10 acessos ' +
          'ativos, `422 too_many_agent_grants`. Na conta de demonstração, `403 DEMO_ACCOUNT`.',
        tags: ['agents'],
        body: ConsentBody,
        response: { 200: ConsentResult, ...errorResponses(400, 401, 403, 404, 409, 422, 429) },
      },
    },
    async (req, reply) => {
      const result = await service.answerRequest(app.config, req.user.id, req.body);
      return reply.header('cache-control', 'no-store').send(result);
    },
  );

  done();
};

/** Só textos nossos entram aqui: nada do que veio no pedido. */
const problemPage = (problem: string) => `<!doctype html>
<html lang="pt-BR">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Tudo Acertado</title>
<h1>Não foi possível conectar</h1>
<p>${problem}</p>
<p>Nenhum acesso foi dado. Volte ao aplicativo e tente conectar de novo.</p>
</html>
`;
