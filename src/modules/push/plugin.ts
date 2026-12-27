import type { FastifyPluginCallback } from 'fastify';
import fp from 'fastify-plugin';
import { PushOutbox } from './outbox.js';
import { DueReminders } from './reminders.js';
import { PushSender } from './sender.js';

/**
 * Cria a fila de notificações (BE-201) e os lembretes que a enchem (BE-202), sem ligar os laços. Registrado depois do banco, como a de e-mails,
 * para parar antes de o pool fechar. Sem as chaves VAPID, nenhum dos dois existe.
 */
const pushPlugin: FastifyPluginCallback = (app, _opts, done) => {
  const { vapid, appUrl } = app.config;
  const outbox = vapid && new PushOutbox(new PushSender(vapid), appUrl, app.log);
  app.decorate('pushOutbox', outbox);
  const reminders = outbox && new DueReminders(outbox, app.log);
  app.decorate('dueReminders', reminders);
  app.addHook('onClose', async () => {
    await reminders?.stop();
    await outbox?.stop();
  });
  done();
};

export default fp(pushPlugin, { name: 'push', fastify: '5.x' });

declare module 'fastify' {
  interface FastifyInstance {
    /** Só existe com as chaves VAPID. */
    pushOutbox: PushOutbox | undefined;
    dueReminders: DueReminders | undefined;
  }
}
