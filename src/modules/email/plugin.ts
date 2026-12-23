import type { FastifyPluginCallback } from 'fastify';
import fp from 'fastify-plugin';
import { createMailer, type Mailer } from '../../lib/mailer/index.js';
import { Outbox } from './outbox.js';

/**
 * Cria a fila de e-mails (BE-146), sem ligar o laço. Registrado depois do banco: no `close`, os hooks
 * rodam do último para o primeiro, e a fila precisa parar antes de o pool fechar.
 */
const emailPlugin: FastifyPluginCallback = (app, _opts, done) => {
  const mailer = createMailer(app.config, app.log);
  const outbox = new Outbox(mailer, app.log);
  app.decorate('mailer', mailer);
  app.decorate('outbox', outbox);
  app.addHook('onClose', () => outbox.stop());
  done();
};

export default fp(emailPlugin, { name: 'email', fastify: '5.x' });

declare module 'fastify' {
  interface FastifyInstance {
    mailer: Mailer;
    outbox: Outbox;
  }
}
