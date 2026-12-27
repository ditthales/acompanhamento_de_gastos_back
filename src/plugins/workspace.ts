import type { FastifyPluginCallback, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';
import { withUserTx, type Tx, type TxOptions } from '../db/tx.js';
import { ApiError } from '../lib/errors.js';

/** Papel de um membro no workspace (enum `workspace_role` do banco). */
export type Role = 'owner' | 'editor' | 'viewer';

/** Mesma ordem do enum no banco: menor = mais poder. */
const RANK: Record<Role, number> = { owner: 0, editor: 1, viewer: 2 };

/** Prefixo das rotas de workspace (`{ws}` na documentação). */
export const WS_PREFIX = '/v1/workspaces/:workspaceId';

/** `true` se a rota fica sob `{ws}` (inclui o próprio `{ws}`). */
export const isWorkspaceRoute = (url: string) =>
  url === WS_PREFIX || url.startsWith(`${WS_PREFIX}/`);

/** O que o handler de uma rota de workspace recebe. */
export interface WsCtx {
  /** Transação da requisição, já com `app.user_id` (BE-004). Use-a para tudo. */
  tx: Tx;
  /** Workspace da URL e o papel do usuário nele. */
  ws: { id: string; role: Role };
  userId: string;
}

/**
 * Abre a transação de uma rota sob `/v1/workspaces/:workspaceId` (BE-007). Todo handler dessas
 * rotas passa por aqui:
 *
 * ```ts
 * app.get('/v1/workspaces/:workspaceId/people', {
 *   config: { minRole: 'viewer' },
 *   schema: { params: WsParams, querystring: ListPeopleQuery },
 * }, (req) => withWorkspace(req, ({ tx, ws }) => peopleService.list(tx, ws.id, req.query)));
 * ```
 *
 * Numa **única transação** (`withUserTx`): confere se o usuário é membro do workspace e tem o
 * papel mínimo da rota (`config.minRole`), guarda `request.workspace` e chama `fn` com a mesma
 * transação. Assim a checagem e o trabalho do serviço são uma coisa só ("uma requisição, uma
 * transação").
 *
 * - Não membro ou workspace inexistente: `404 WORKSPACE_NOT_FOUND` (não revela se existe).
 * - Papel insuficiente: `403 FORBIDDEN`.
 * - Espaço arquivado: só leitura (`GET`). O resto dá `409 WORKSPACE_ARCHIVED` (BE-180), a menos que a
 *   rota declare `config.allowArchived`.
 * - `workspaceId` que não é UUID: `400 VALIDATION_ERROR`, pelo schema `WsParams` da rota,
 *   antes de tocar no banco.
 *
 * O RLS continua valendo por baixo; isto só dá erros mais claros.
 *
 * Recebe `req` em vez de embrulhar o handler para que `req.body`/`req.query` continuem com os
 * tipos inferidos do schema Zod da rota.
 */
export async function withWorkspace<T>(
  req: FastifyRequest,
  fn: (ctx: WsCtx) => T | Promise<T>,
  options: TxOptions = {},
): Promise<T> {
  const { minRole, allowArchived = req.method === 'GET' || req.method === 'HEAD' } =
    req.routeOptions.config;
  // O plugin já recusa no registro rota de {ws} sem minRole; isto cobre um uso fora de {ws}.
  if (!minRole) throw new Error(`Rota ${req.routeOptions.url} sem config.minRole (BE-007)`);
  const { workspaceId } = req.params as { workspaceId?: unknown };
  if (typeof workspaceId !== 'string') {
    throw new Error(`Rota ${req.routeOptions.url} sem :workspaceId (BE-007)`);
  }

  const origin = { requestId: req.id };
  return runInWorkspace(
    { userId: req.user.id, workspaceId, minRole, allowArchived, origin, ...options },
    (ctx) => {
      req.workspace = ctx.ws;
      return fn(ctx);
    },
  );
}

/**
 * A mesma transação e as mesmas conferências de `withWorkspace`, para quem não chega por uma rota de
 * `{ws}`: as ferramentas dos agentes (BE-163). Rotas usam `withWorkspace`. Aqui, espaço arquivado é
 * recusado até para ler: arquivar tira os agentes (BE-180).
 */
export async function runInWorkspace<T>(
  {
    userId,
    workspaceId,
    minRole,
    allowArchived = false,
    ...options
  }: {
    userId: string;
    workspaceId: string;
    minRole: Role;
    allowArchived?: boolean;
  } & TxOptions,
  fn: (ctx: WsCtx) => T | Promise<T>,
): Promise<T> {
  return withUserTx(
    userId,
    async (tx) => {
      const { rows } = await tx.query<{ role: Role; archived: boolean }>(
        `SELECT m.role, w.archived_at IS NOT NULL AS archived
           FROM workspace_members m JOIN workspaces w ON w.id = m.workspace_id
          WHERE m.workspace_id = $1 AND m.user_id = current_app_user()`,
        [workspaceId],
      );
      if (!rows[0]) throw new ApiError(404, 'WORKSPACE_NOT_FOUND');
      const { role, archived } = rows[0];
      if (RANK[role] > RANK[minRole]) throw new ApiError(403, 'FORBIDDEN');
      if (archived && !allowArchived) throw new ApiError(409, 'WORKSPACE_ARCHIVED');

      return fn({ tx, ws: { id: workspaceId, role }, userId });
    },
    options,
  );
}

/**
 * Plugin do BE-007: declara `request.workspace` e
 * - recusa, **no registro**, rota sob `{ws}` sem `config.minRole`, sem schema de `params` ou
 *   pública: uma rota esquecida derruba o boot (e os testes), nunca fica aberta;
 * - responde `500` se uma rota sob `{ws}` respondeu com sucesso sem passar por
 *   `withWorkspace` (o teste da rota pega o esquecimento).
 */
const workspacePlugin: FastifyPluginCallback = (app, _opts, done) => {
  app.decorateRequest('workspace', null as unknown as FastifyRequest['workspace']);
  const routes: WorkspaceRoute[] = [];
  app.decorate('workspaceRoutes', routes);

  app.addHook('onSend', async (req, reply) => {
    if (reply.statusCode >= 400 || req.workspace) return;
    if (req.is404 || !isWorkspaceRoute(req.routeOptions.url ?? '')) return;
    throw new Error(`${req.method} ${req.routeOptions.url} não usou withWorkspace (BE-007)`);
  });

  app.addHook('onRoute', (route) => {
    if (!isWorkspaceRoute(route.url)) return;
    const where = `${String(route.method)} ${route.url}`;
    const config = route.config as
      { minRole?: unknown; public?: unknown; allowArchived?: boolean } | undefined;
    if (config?.public === true) {
      throw new Error(`${where}: rota de workspace não pode ser pública (BE-007)`);
    }
    if (typeof config?.minRole !== 'string' || !(config.minRole in RANK)) {
      throw new Error(`${where}: declare config.minRole = owner | editor | viewer (BE-007)`);
    }
    if (!route.schema?.params) {
      throw new Error(`${where}: declare schema.params (WsParams) para validar o UUID (BE-007)`);
    }
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    for (const method of methods) {
      routes.push({
        method: String(method),
        url: route.url,
        minRole: config.minRole as Role,
        allowArchived: config.allowArchived ?? false,
      });
    }
  });

  done();
};

export default fp(workspacePlugin, { name: 'workspace', fastify: '5.x', dependencies: ['auth'] });

/** Uma rota sob `{ws}` e o papel mínimo que declarou. */
export interface WorkspaceRoute {
  method: string;
  url: string;
  minRole: Role;
  /** Escreve em espaço arquivado (`config.allowArchived`). */
  allowArchived: boolean;
}

declare module 'fastify' {
  interface FastifyInstance {
    /** Rotas sob `{ws}` registradas até agora (o teste de cobertura de papéis lê esta lista). */
    workspaceRoutes: readonly WorkspaceRoute[];
  }
  interface FastifyContextConfig {
    /** Escrita que vale em espaço arquivado. Sem esta marcação, só `GET` (BE-180). */
    allowArchived?: boolean;
  }
  interface FastifyRequest {
    /** Workspace da URL e o papel do usuário. Preenchido por `withWorkspace` (BE-007). */
    workspace: { id: string; role: Role };
  }
}
