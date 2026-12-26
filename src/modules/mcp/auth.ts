import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Config } from '../../config.js';
import { ApiError } from '../../lib/errors.js';
import type { ActiveGrant } from '../agents/repository.js';
import { bearerChallenge } from '../oauth/metadata.js';
import { recordAgentUse, verifyAgentToken } from '../agents/service.js';

const BEARER = /^Bearer +(\S+) *$/i;

/**
 * Confere a credencial de um agente em `/mcp/workspaces/:workspaceId` (BE-163) e preenche
 * `request.agent`. Chamada pelo plugin `auth` nas rotas com `config: { auth: 'agent' }`.
 *
 * - `Origin` de navegador fora de `CORS_ORIGINS`: `403`. Um site qualquer não fala com o endpoint por um
 *   navegador (DNS rebinding). Agentes não mandam `Origin`.
 * - Sem token, ou com um que não vale para este espaço: `401` com `WWW-Authenticate`, por onde o
 *   cliente descobre como se autorizar (BE-165). A resposta não
 *   diz o motivo. Quem saiu do espaço perdeu os acessos junto (BE-162), então cai aqui também.
 */
export async function authenticateAgent(
  req: FastifyRequest,
  reply: FastifyReply,
  config: Config,
): Promise<void> {
  const { origin } = req.headers;
  if (origin !== undefined && !config.corsOrigins.includes(origin)) {
    throw new ApiError(403, 'FORBIDDEN');
  }

  const token = BEARER.exec(req.headers.authorization ?? '')?.[1];
  const workspaceId = (req.params as { workspaceId: string }).workspaceId.toLowerCase();
  const grant = token ? await verifyAgentToken(token, workspaceId) : undefined;
  if (!grant) {
    const challenge = bearerChallenge(config, workspaceId, token !== undefined);
    reply.header('www-authenticate', challenge);
    throw new ApiError(
      401,
      'UNAUTHENTICATED',
      'Acesso de agente ausente, vencido ou revogado. Autorize o agente de novo no app.',
    );
  }

  req.agent = grant;
  // Só uma anotação para a tela: se falhar, a consulta do agente segue.
  await recordAgentUse(grant).catch((err: unknown) => {
    req.log.warn({ err }, 'último uso do agente não anotado');
  });
}

declare module 'fastify' {
  interface FastifyRequest {
    /** A autorização do agente que está chamando. Preenchida só nas rotas de agente (BE-163). */
    agent: ActiveGrant;
  }
}
