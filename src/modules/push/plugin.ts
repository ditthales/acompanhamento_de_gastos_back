import type { FastifyPluginCallback } from 'fastify';
import fp from 'fastify-plugin';
import { PushOutbox } from './outbox.js';
import { PushSender } from './sender.js';

/**
 * Cria a fila de notificações (BE-201), sem ligar o laço. Registrado depois do banco, como a de e-mails,
 * para parar antes de o pool fechar. Sem as chaves VAPID, não existe fila.
 */
const pushPlugin: FastifyPluginCallback = (app, _opts, done) => {
  const { vapid, appUrl } = app.config;
  const outbox = vapid && new PushOutbox(new PushSender(vapid), appUrl, app.log);
  app.decorate('pushOutbox', outbox);
  if (outbox) app.addHook('onClose', () => outbox.stop());
  done();
};

export default fp(pushPlugin, { name: 'push', fastify: '5.x' });

declare module 'fastify' {
  interface FastifyInstance {
    /** Só existe com as chaves VAPID. */
    pushOutbox: PushOutbox | undefined;
  }
}
