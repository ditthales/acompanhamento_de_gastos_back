// Registra as rotas no Fastify: papel mínimo, schemas e chamada ao serviço. Sem SQL.
import type { FastifyPluginCallback } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { errorResponses, WsParams } from '../../lib/schemas.js';
import { withWorkspace } from '../../plugins/workspace.js';
import { Member, MemberList, MemberParams, UpdateMemberBody } from './schemas.js';
import * as service from './service.js';

/** Rotas de `{ws}/members` (BE-181). */
export const memberRoutes: FastifyPluginCallback = (instance, _opts, done) => {
  const app = instance.withTypeProvider<ZodTypeProvider>();

  app.get(
    '/v1/workspaces/:workspaceId/members',
    {
      config: { minRole: 'viewer' },
      schema: {
        summary: 'Listar membros',
        description:
          'Quem participa do espaço, o papel e desde quando. Em `guests`, quem só vê o que deve ' +
          '(convite `person`). O e-mail só o owner vê.',
        tags: ['members'],
        params: WsParams,
        response: { 200: MemberList, ...errorResponses(400, 401, 404, 429) },
      },
    },
    (req) => withWorkspace(req, service.getMembers),
  );

  app.patch(
    '/v1/workspaces/:workspaceId/members/:userId',
    {
      config: { minRole: 'owner', demo: 'blocked' },
      schema: {
        summary: 'Mudar o papel de um membro',
        description:
          'Só o owner. Para passar a posse, promova a outra pessoa a `owner` e depois se rebaixe. ' +
          'Rebaixar o único owner: `409 LAST_OWNER`. Quem passa a `viewer` perde os acessos de agentes. ' +
          'Na conta de demonstração, `403 DEMO_ACCOUNT`.',
        tags: ['members'],
        params: MemberParams,
        body: UpdateMemberBody,
        response: { 200: Member, ...errorResponses(400, 401, 403, 404, 409, 429) },
      },
    },
    (req) =>
      withWorkspace(req, (ctx) => service.updateMember(ctx, req.params.userId, req.body.role)),
  );

  app.delete(
    '/v1/workspaces/:workspaceId/members/:userId',
    {
      config: { minRole: 'viewer', allowArchived: true, demo: 'blocked' },
      schema: {
        summary: 'Remover um membro ou sair do espaço',
        description:
          'O owner remove qualquer um, de `items` ou de `guests`; os outros, só a si mesmos (`403 FORBIDDEN`). Vale na requisição ' +
          'seguinte. Revoga os acessos de agentes da pessoa no espaço e desfaz a ligação dela com o ' +
          'cadastro de pessoas. O que ela lançou fica. O único owner não sai: `409 LAST_OWNER`. Vale ' +
          'também em espaço arquivado. Na conta de demonstração, `403 DEMO_ACCOUNT`.',
        tags: ['members'],
        params: MemberParams,
        response: {
          204: z.null().describe('Fora do espaço.'),
          ...errorResponses(400, 401, 403, 404, 409, 429),
        },
      },
    },
    async (req, reply) => {
      await withWorkspace(req, (ctx) => service.deleteMember(ctx, req.params.userId));
      return reply.code(204).send(null);
    },
  );

  done();
};
