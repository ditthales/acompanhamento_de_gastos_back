// Registra as rotas no Fastify: papel mínimo, schemas e chamada ao serviço. Sem SQL.
import type { FastifyPluginCallback } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { withUserTx } from '../../db/tx.js';
import { errorResponses, WsParams } from '../../lib/schemas.js';
import { withWorkspace } from '../../plugins/workspace.js';
import { WorkspaceMembership } from '../me/schemas.js';
import {
  CreateWorkspaceBody,
  ListWorkspacesQuery,
  UpdateWorkspaceBody,
  WorkspaceDetail,
  WorkspaceList,
} from './schemas.js';
import * as service from './service.js';

/** Rotas de `/v1/workspaces` (BE-020, BE-180) e `{ws}` (BE-021, BE-022, BE-180). */
export const workspaceRoutes: FastifyPluginCallback = (instance, _opts, done) => {
  const app = instance.withTypeProvider<ZodTypeProvider>();

  app.get(
    '/v1/workspaces',
    {
      schema: {
        summary: 'Listar workspaces',
        description:
          'Workspaces em que o usuário logado é membro, com o papel dele em cada um, do mais antigo ' +
          'ao mais novo. Os arquivados só vêm com `include_archived=true`.',
        tags: ['workspaces'],
        querystring: ListWorkspacesQuery,
        response: {
          200: WorkspaceList,
          ...errorResponses(400, 401, 429),
        },
      },
    },
    (req) => withUserTx(req.user.id, (tx) => service.listWorkspaces(tx, req.query)),
  );

  app.post(
    '/v1/workspaces',
    {
      config: { demo: 'blocked' },
      schema: {
        summary: 'Criar workspace',
        description:
          'Cria um espaço em que o usuário é owner, com a pessoa "eu" e as 14 categorias padrão, como ' +
          'no cadastro. No máximo 10 ativos de que ele é owner: acima disso, `422 BUSINESS_RULE` ' +
          '`too_many_workspaces`. Na conta de demonstração, `403 DEMO_ACCOUNT`.',
        tags: ['workspaces'],
        body: CreateWorkspaceBody,
        response: {
          201: WorkspaceDetail,
          ...errorResponses(400, 401, 403, 409, 422, 429),
        },
      },
    },
    async (req, reply) => {
      const workspace = await withUserTx(req.user.id, (tx) =>
        service.createWorkspace(tx, req.body),
      );
      return reply.code(201).header('location', `/v1/workspaces/${workspace.id}`).send(workspace);
    },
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
      config: { minRole: 'owner', allowArchived: true, demo: 'allowed' },
      schema: {
        summary: 'Renomear ou restaurar workspace',
        description:
          'Muda o nome e, com `archived: false`, restaura um espaço arquivado. Só o owner pode ' +
          '(`editor` e `viewer` recebem `403 FORBIDDEN`). Renomear um arquivado sem restaurar: `409 ' +
          'WORKSPACE_ARCHIVED`. Restaurar com 10 ativos: `422 BUSINESS_RULE` `too_many_workspaces`. ' +
          'A moeda fica fixa em BRL: mandar `currency` dá `400`.',
        tags: ['workspaces'],
        params: WsParams,
        body: UpdateWorkspaceBody,
        response: {
          200: WorkspaceMembership,
          ...errorResponses(400, 401, 403, 404, 409, 422, 429),
        },
      },
    },
    (req) => withWorkspace(req, ({ tx, ws }) => service.updateWorkspace(tx, ws, req.body)),
  );

  app.delete(
    '/v1/workspaces/:workspaceId',
    {
      config: { minRole: 'owner', allowArchived: true, demo: 'blocked' },
      schema: {
        summary: 'Arquivar workspace',
        description:
          'O espaço sai da lista de todos os membros e fica só para leitura: escrever nele dá `409 ' +
          'WORKSPACE_ARCHIVED`. Revoga os acessos de agentes. Nada é apagado, e `PATCH` com ' +
          '`archived: false` restaura. Já arquivado: `204`, sem mudar nada. O único espaço ativo de ' +
          'quem pede: `409 LAST_WORKSPACE`. Na conta de demonstração, `403 DEMO_ACCOUNT`.',
        tags: ['workspaces'],
        params: WsParams,
        response: {
          204: z.null().describe('Espaço arquivado.'),
          ...errorResponses(400, 401, 403, 404, 409, 429),
        },
      },
    },
    async (req, reply) => {
      await withWorkspace(req, ({ tx, ws }) => service.archiveWorkspace(tx, ws.id));
      return reply.code(204).send(null);
    },
  );

  done();
};
