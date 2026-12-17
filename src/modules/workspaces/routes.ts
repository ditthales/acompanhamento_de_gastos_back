// Registra as rotas no Fastify: papel mínimo, schemas e chamada ao serviço. Sem SQL.
import type { FastifyPluginCallback } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { withUserTx } from '../../db/tx.js';
import { errorResponses, WsParams } from '../../lib/schemas.js';
import { withWorkspace } from '../../plugins/workspace.js';
import { WorkspaceMembership } from '../me/schemas.js';
import { UpdateWorkspaceBody, WorkspaceDetail, WorkspaceList } from './schemas.js';
import * as service from './service.js';

/** Rotas de `/v1/workspaces` (BE-020) e `{ws}` (BE-021, BE-022). */
export const workspaceRoutes: FastifyPluginCallback = (instance, _opts, done) => {
  const app = instance.withTypeProvider<ZodTypeProvider>();

  app.get(
    '/v1/workspaces',
    {
      schema: {
        summary: 'Listar workspaces',
        description:
          'Workspaces não arquivados em que o usuário logado é membro, com o papel dele em ' +
          'cada um, do mais antigo ao mais novo. No MVP cada usuário tem um só.',
        tags: ['workspaces'],
        response: {
          200: WorkspaceList,
          ...errorResponses(401, 429),
        },
      },
    },
    (req) => withUserTx(req.user.id, (tx) => service.listWorkspaces(tx)),
  );

  app.get(
    '/v1/workspaces/:workspaceId',
    {
      config: { minRole: 'viewer' },
      schema: {
        summary: 'Detalhar workspace',
        description:
          'Dados do workspace, papel do usuário nele e contadores úteis ao onboarding: contas e ' +
          'pessoas não arquivadas (a pessoa "eu" não conta), ciclos e o ciclo atual ' +
          '(`open_cycle_id`, ou `null`).',
        tags: ['workspaces'],
        params: WsParams,
        response: {
          200: WorkspaceDetail,
          ...errorResponses(400, 401, 404, 429),
        },
      },
    },
    (req) => withWorkspace(req, ({ tx, ws }) => service.getWorkspace(tx, ws)),
  );

  app.patch(
    '/v1/workspaces/:workspaceId',
    {
      config: { minRole: 'owner' },
      schema: {
        summary: 'Renomear workspace',
        description:
          'Muda o nome do workspace. Só o owner pode (`editor` e `viewer` recebem ' +
          '`403 FORBIDDEN`). A moeda fica fixa em BRL no MVP: mandar `currency` dá `400`.',
        tags: ['workspaces'],
        params: WsParams,
        body: UpdateWorkspaceBody,
        response: {
          200: WorkspaceMembership,
          ...errorResponses(400, 401, 403, 404, 429),
        },
      },
    },
    (req) => withWorkspace(req, ({ tx, ws }) => service.updateWorkspace(tx, ws, req.body)),
  );

  done();
};
