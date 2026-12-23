import type { FastifyBaseLogger } from 'fastify';
import type { Mailer } from './index.js';

/** Desenvolvimento: o e-mail sai no log, com o link. Em produção a API nem sobe sem SMTP. */
export const logMailer = (log: FastifyBaseLogger): Mailer => ({
  send: ({ to, subject, text }) => {
    log.info({ to, subject, text }, 'e-mail (sem SMTP_URL, só no log)');
    return Promise.resolve();
  },
  close: () => {},
});
