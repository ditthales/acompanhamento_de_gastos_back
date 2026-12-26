import { createMcpHandler } from '@modelcontextprotocol/server';
import type { FastifyPluginCallback, FastifyRequest } from 'fastify';
import { ApiError } from '../../lib/errors.js';
import { createMcpServer } from './server.js';
import type { ToolSession } from './tool.js';
import { TOOLS } from './tools/index.js';

/** Chamadas por minuto de cada autorização, num contador separado do limite do app. */
export const AGENT_RATE_LIMIT_MAX = 60;

/**
 * `/mcp/workspaces/:workspaceId` (BE-163): a porta dos agentes de IA, em MCP (Streamable HTTP sem
 * sessão). Cada espaço tem o seu endereço, e nenhuma ferramenta recebe o espaço como argumento.
 *
 * A autenticação é a do agente (`authenticateAgent`). O protocolo fica com o SDK; aqui ficam o limite,
 * o log e a ponte entre a requisição do Fastify e a do SDK. `GET` e `DELETE` eram das sessões, que não
 * existem mais: o SDK responde `405`, como a especificação pede.
 */
export const mcpRoutes: FastifyPluginCallback = (app, _opts, done) => {
  app.route({
    method: ['GET', 'POST', 'DELETE'],
    url: '/mcp/workspaces/:workspaceId',
    bodyLimit: 64 * 1024,
    config: {
      auth: 'agent',
      demo: 'allowed',
      rateLimit: {
        max: AGENT_RATE_LIMIT_MAX,
        timeWindow: '1 minute',
        keyGenerator: (req: FastifyRequest) => `grant:${req.agent.id}`,
      },
    },
    schema: { hide: true },
    handler: async (req, reply) => {
      // Um lote contaria como uma chamada só no limite.
      if (Array.isArray(req.body)) {
        throw new ApiError(400, 'VALIDATION_ERROR', undefined, [{ issue: 'batch_not_supported' }]);
      }

      const session: ToolSession = { agent: req.agent, log: req.log, requestId: req.id };
      const handler = createMcpHandler(() => createMcpServer(session), {
        responseMode: 'json',
        // Sem canais abertos: nada muda no meio da conexão para o servidor avisar.
        maxSubscriptions: 0,
        // As mensagens do SDK podem citar argumentos, então só o tipo do erro vai para o log.
        logger: {},
        onerror: (err) => req.log.debug({ error: err.name }, 'erro de protocolo MCP'),
      });
      const started = performance.now();
      const response = await handler.fetch(toWebRequest(req), { parsedBody: req.body });
      const body = await response.text();

      const tool = calledTool(req.body);
      if (tool) {
        const ms = Math.round(performance.now() - started);
        req.log.info(
          { grant_id: req.agent.id, tool, ms, result: session.result ?? 'refused' },
          'ferramenta de agente',
        );
      }

      reply.code(response.status).header('cache-control', 'no-store');
      for (const name of ['content-type', 'allow']) {
        const value = response.headers.get(name);
        if (value) reply.header(name, value);
      }
      return reply.send(body);
    },
  });

  done();
};

/** A requisição no formato do SDK. O token fica de fora: já foi conferido. */
function toWebRequest(req: FastifyRequest): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (name === 'authorization' || name === 'cookie' || value === undefined) continue;
    headers.set(name, Array.isArray(value) ? value.join(', ') : value);
  }
  return new Request(new URL(req.url, 'http://localhost'), { method: req.method, headers });
}

/** A ferramenta que o pedido chama, para o log. Um nome que não existe pode ser qualquer texto. */
function calledTool(body: unknown): string | undefined {
  const { method, params } = (body ?? {}) as { method?: unknown; params?: { name?: unknown } };
  if (method !== 'tools/call') return undefined;
  return TOOLS.find((tool) => tool.name === params?.name)?.name ?? 'desconhecida';
}
