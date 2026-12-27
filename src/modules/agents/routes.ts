// Registra as rotas no Fastify: papel mínimo, schemas e chamada ao serviço. Sem SQL.
import type { FastifyPluginCallback } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { created } from '../../lib/http.js';
import { errorResponses, WsIdParams, WsParams } from '../../lib/schemas.js';
import { withWorkspace } from '../../plugins/workspace.js';
import { AgentGrantList, CreateAgentGrantBody, CreatedAgentGrant } from './schemas.js';
import * as service from './service.js';

/** Rotas de `{ws}/agent-grants` (BE-162). */
export const agentRoutes: FastifyPluginCallback = (instance, _opts, done) => {
  const app = instance.withTypeProvider<ZodTypeProvider>();

  app.get(
    '/v1/workspaces/:workspaceId/agent-grants',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Listar agentes com acesso',
        description:
          'Os acessos de agentes de IA a este espaço, do mais novo para o mais antigo. Cada pessoa ' +
          'vê os seus; o dono do espaço, os de todos. Os vencidos aparecem até 30 dias depois; os ' +
          'revogados, não. O token nunca aparece aqui.',
        tags: ['agents'],
        params: WsParams,
        response: { 200: AgentGrantList, ...errorResponses(400, 401, 403, 404, 429) },
      },
    },
    (req) => withWorkspace(req, (ctx) => service.listAgentGrants(ctx)),
  );

  app.post(
    '/v1/workspaces/:workspaceId/agent-grants',
    {
      config: { minRole: 'editor', demo: 'blocked' },
      schema: {
        summary: 'Criar token de agente',
        description:
          'Cria um token para um agente de IA ler este espaço. O token aparece **só nesta ' +
          'resposta**. Vale de 1 a 365 dias (padrão 90) e não serve em outro espaço nem no resto da ' +
          'API. A pessoa recebe um e-mail de aviso. Com 10 acessos ativos no espaço, ' +
          '`422 too_many_agent_grants`. Na conta de demonstração, `403 DEMO_ACCOUNT`.',
        tags: ['agents'],
        params: WsParams,
        body: CreateAgentGrantBody,
        response: {
          201: CreatedAgentGrant,
          ...errorResponses(400, 401, 403, 404, 409, 422, 429),
        },
      },
    },
    async (req, reply) => {
      const grant = await withWorkspace(req, (ctx) =>
        service.createAgentGrant(ctx, app.config.appUrl, req.body),
      );
      reply.header('cache-control', 'no-store');
      return created(
        reply,
        `/v1/workspaces/${req.params.workspaceId}/agent-grants/${grant.id}`,
        grant,
      );
    },
  );

  app.delete(
    '/v1/workspaces/:workspaceId/agent-grants/:id',
    {
      config: { minRole: 'editor', demo: 'allowed' },
      schema: {
        summary: 'Revogar o acesso de um agente',
        description:
          'O agente para de ler já na próxima consulta. Cada pessoa revoga os seus; o dono do ' +
          'espaço, os de todos. Acesso de outra pessoa, inexistente ou já revogado dá `404`.',
        tags: ['agents'],
        params: WsIdParams,
        response: {
          204: z.null().describe('Revogado.'),
          ...errorResponses(400, 401, 403, 404, 409, 429),
        },
      },
    },
    async (req, reply) => {
      await withWorkspace(req, (ctx) => service.revokeAgentGrant(ctx, req.params.id));
      return reply.code(204).send(null);
    },
  );

  done();
};
