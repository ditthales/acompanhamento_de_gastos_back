// Registra as rotas no Fastify: papel mínimo, schemas e chamada ao serviço. Sem SQL.
import type { FastifyPluginCallback } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { withUserTx } from '../../db/tx.js';
import { created } from '../../lib/http.js';
import { errorResponses, WsIdParams, WsParams } from '../../lib/schemas.js';
import { AUTH_RATE_LIMIT } from '../../plugins/rate-limit.js';
import { withWorkspace } from '../../plugins/workspace.js';
import { previewInvitation } from '../auth/workspace-invitations.js';
import {
  AcceptedInvitation,
  CreateInvitationBody,
  Invitation,
  InvitationList,
  InvitationPreview,
  InvitationTokenParams,
} from './schemas.js';
import * as service from './service.js';

/** Rotas de `{ws}/invitations` e de `/v1/invitations` (BE-182). */
export const invitationRoutes: FastifyPluginCallback = (instance, _opts, done) => {
  const app = instance.withTypeProvider<ZodTypeProvider>();

  app.get(
    '/v1/workspaces/:workspaceId/invitations',
    {
      config: { minRole: 'owner' },
      schema: {
        summary: 'Listar convites sem resposta',
        description:
          'Os que esperam resposta e os que venceram. Aceitos e cancelados saem da lista.',
        tags: ['invitations'],
        params: WsParams,
        response: { 200: InvitationList, ...errorResponses(400, 401, 403, 404, 429) },
      },
    },
    (req) => withWorkspace(req, service.getInvitations),
  );

  app.post(
    '/v1/workspaces/:workspaceId/invitations',
    {
      // Cada convite manda um e-mail a quem não pediu: o limite é por usuário e por hora.
      config: { minRole: 'owner', demo: 'blocked', rateLimit: { max: 30, timeWindow: '1 hour' } },
      schema: {
        summary: 'Convidar para o espaço',
        description:
          'Manda por e-mail um link de uso único, que vale 7 dias, e cancela o convite anterior ao ' +
          'mesmo endereço. Só a conta com esse e-mail aceita; quem não tem cria uma pelo link. Não se ' +
          'convida como `owner`. Quem já tem o acesso: `409 ALREADY_MEMBER`. `422 BUSINESS_RULE` com ' +
          '`email_not_verified` (confirme o seu e-mail antes), `too_many_invitations` (20 à espera), ' +
          '`self_person`, `person_archived` ou `person_already_linked`. Limite de 30 por hora. Na conta ' +
          'de demonstração, `403 DEMO_ACCOUNT`.',
        tags: ['invitations'],
        params: WsParams,
        body: CreateInvitationBody,
        response: { 201: Invitation, ...errorResponses(400, 401, 403, 404, 409, 422, 429) },
      },
    },
    async (req, reply) => {
      const invitation = await withWorkspace(req, (ctx) =>
        service.createInvitation(ctx, app.config.appUrl, req.body),
      );
      return created(
        reply,
        `/v1/workspaces/${req.params.workspaceId}/invitations/${invitation.id}`,
        invitation,
      );
    },
  );

  app.delete(
    '/v1/workspaces/:workspaceId/invitations/:id',
    {
      config: { minRole: 'owner', demo: 'allowed' },
      schema: {
        summary: 'Cancelar um convite',
        description: 'O link deixa de valer na hora. Já aceito, cancelado ou inexistente: `404`.',
        tags: ['invitations'],
        params: WsIdParams,
        response: {
          204: z.null().describe('Cancelado.'),
          ...errorResponses(400, 401, 403, 404, 409, 429),
        },
      },
    },
    async (req, reply) => {
      await withWorkspace(req, (ctx) => service.cancelInvitation(ctx, req.params.id));
      return reply.code(204).send(null);
    },
  );

  app.get(
    '/v1/invitations/:token',
    {
      config: { public: true, rateLimit: { ...AUTH_RATE_LIMIT, max: 30 } },
      schema: {
        summary: 'Ver um convite',
        description:
          'Quem convidou, o espaço e o acesso, para a tela que o link abre. Sem login. Convite ' +
          'inexistente, vencido, usado ou cancelado: `400 INVALID_TOKEN`, sem dizer qual.',
        tags: ['invitations'],
        params: InvitationTokenParams,
        response: { 200: InvitationPreview, ...errorResponses(400, 429) },
      },
    },
    (req) => previewInvitation(req.params.token),
  );

  app.post(
    '/v1/invitations/:token',
    {
      config: { demo: 'blocked' },
      schema: {
        summary: 'Aceitar um convite',
        description:
          'A conta logada precisa ter o e-mail convidado: `403 INVITATION_EMAIL_MISMATCH`. Confirma o ' +
          'e-mail, porque o link chegou por ele. Quem criou a conta agora passa a abrir o app neste ' +
          'espaço. Aceitar de novo responde o mesmo. Convite que não vale: `400 INVALID_TOKEN`. Na ' +
          'conta de demonstração, `403 DEMO_ACCOUNT`.',
        tags: ['invitations'],
        params: InvitationTokenParams,
        response: { 200: AcceptedInvitation, ...errorResponses(400, 401, 403, 429) },
      },
    },
    (req) =>
      withUserTx(req.user.id, (tx) => service.acceptByToken(tx, req.params.token), {
        origin: { requestId: req.id },
      }),
  );

  done();
};
