// Registra as rotas no Fastify: schemas e chamada ao serviço. Sem SQL.
import type { FastifyPluginCallback } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { withUserTx } from '../../db/tx.js';
import { errorResponses } from '../../lib/schemas.js';
import { deleteSubscription, updatePreferences } from './repository.js';
import {
  DeviceBody,
  NotificationPreferences,
  PushStatus,
  PushSubscriptionBody,
  UpdatePreferencesBody,
} from './schemas.js';
import * as service from './service.js';

/** Rotas de `/v1/me/push` e `/v1/me/notification-preferences` (BE-200). */
export const pushRoutes: FastifyPluginCallback = (instance, _opts, done) => {
  const app = instance.withTypeProvider<ZodTypeProvider>();

  app.get(
    '/v1/me/push',
    {
      schema: {
        summary: 'Se há notificações neste servidor',
        description: 'E a chave pública com que o navegador liga este aparelho.',
        tags: ['push'],
        response: { 200: PushStatus, ...errorResponses(401, 429) },
      },
    },
    () => service.getPushStatus(app.config),
  );

  app.put(
    '/v1/me/push/subscription',
    {
      config: { demo: 'blocked' },
      schema: {
        summary: 'Ligar as notificações neste aparelho',
        description:
          'Guarda ou atualiza o aparelho; repetir não duplica. As outras contas ' +
          'logadas no mesmo aparelho continuam recebendo. Sair da conta o desliga. Até 10 por pessoa: o seguinte tira o usado há mais tempo. ' +
          'Servidor sem notificações: `409 PUSH_DISABLED`. Na conta de demonstração, `403 DEMO_ACCOUNT`.',
        tags: ['push'],
        body: PushSubscriptionBody,
        response: {
          204: z.null().describe('Ligado.'),
          ...errorResponses(400, 401, 403, 409, 429),
        },
      },
    },
    async (req, reply) => {
      await withUserTx(req.user.id, (tx) =>
        service.saveSubscription(tx, app.config, req.user, req.body),
      );
      return reply.code(204).send(null);
    },
  );

  app.delete(
    '/v1/me/push/subscription',
    {
      config: { demo: 'allowed' },
      schema: {
        summary: 'Desligar as notificações neste aparelho',
        description: 'Responde `204` mesmo se o aparelho não existe ou é de outra pessoa.',
        tags: ['push'],
        body: DeviceBody,
        response: { 204: z.null().describe('Desligado.'), ...errorResponses(400, 401, 429) },
      },
    },
    async (req, reply) => {
      await withUserTx(req.user.id, (tx) => deleteSubscription(tx, req.user.id, req.body.endpoint));
      return reply.code(204).send(null);
    },
  );

  app.post(
    '/v1/me/push/test',
    {
      config: { demo: 'blocked', rateLimit: { max: 5, timeWindow: '1 hour' } },
      schema: {
        summary: 'Mandar uma notificação de teste',
        description:
          'Só para este aparelho, em alguns segundos. Aparelho não ligado, ou de outra pessoa: `404`. ' +
          'Servidor sem notificações: `409 PUSH_DISABLED`. Limite de 5 por hora. Na conta de ' +
          'demonstração, `403 DEMO_ACCOUNT`.',
        tags: ['push'],
        body: DeviceBody,
        response: {
          204: z.null().describe('A caminho.'),
          ...errorResponses(400, 401, 403, 404, 409, 429),
        },
      },
    },
    async (req, reply) => {
      await withUserTx(req.user.id, (tx) =>
        service.sendTest(tx, app.config, req.user.id, req.body.endpoint),
      );
      app.pushOutbox?.wake();
      return reply.code(204).send(null);
    },
  );

  app.get(
    '/v1/me/notification-preferences',
    {
      schema: {
        summary: 'Preferências de notificação',
        description: 'Valem em todos os aparelhos da pessoa. Sem nada gravado, vêm os padrões.',
        tags: ['push'],
        response: { 200: NotificationPreferences, ...errorResponses(401, 429) },
      },
    },
    (req) => withUserTx(req.user.id, (tx) => service.getPreferences(tx, req.user.id)),
  );

  app.patch(
    '/v1/me/notification-preferences',
    {
      config: { demo: 'blocked' },
      schema: {
        summary: 'Alterar as preferências de notificação',
        description: 'Muda só os campos enviados. Na conta de demonstração, `403 DEMO_ACCOUNT`.',
        tags: ['push'],
        body: UpdatePreferencesBody,
        response: { 200: NotificationPreferences, ...errorResponses(400, 401, 403, 429) },
      },
    },
    (req) => withUserTx(req.user.id, (tx) => updatePreferences(tx, req.user.id, req.body)),
  );

  done();
};
