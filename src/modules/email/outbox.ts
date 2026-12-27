import type { FastifyBaseLogger } from 'fastify';
import { withAnonTx, type Tx } from '../../db/tx.js';
import type { Mailer } from '../../lib/mailer/index.js';
import { PollingQueue } from '../../lib/polling-queue.js';
import {
  claimNextEmail,
  failAbandonedEmails,
  insertEmail,
  markEmailFailed,
  markEmailSent,
} from './repository.js';
import { renderTemplate, type TemplateName, type TemplatePayload } from './templates.js';

/** Espera depois de cada tentativa: 5 tentativas em cerca de 7 h. */
export const BACKOFF_SECONDS = [2 * 60, 10 * 60, 60 * 60, 6 * 60 * 60, 5 * 60] as const;

/** Põe um e-mail na fila, na transação da ação que o causou. Só sai se ela fizer COMMIT. */
export const enqueueEmail = <T extends TemplateName>(
  tx: Tx,
  to: string,
  template: T,
  payload: TemplatePayload<T>,
): Promise<void> => insertEmail(tx, to, template, payload);

/** Só os códigos: a mensagem do provedor costuma repetir o endereço da pessoa. */
function errorCodes(error: unknown) {
  const { code, responseCode } = error as { code?: unknown; responseCode?: unknown };
  return { code, response_code: responseCode };
}

/**
 * Envia os e-mails da fila, um por vez, no próprio processo da API (BE-146). Nenhuma conexão com o
 * banco fica presa enquanto o provedor responde.
 */
export class Outbox extends PollingQueue {
  constructor(
    private readonly mailer: Mailer,
    log: FastifyBaseLogger,
  ) {
    super('e-mails', log);
  }

  override async stop(): Promise<void> {
    await super.stop();
    this.mailer.close();
  }

  protected async sendAll(): Promise<void> {
    const abandoned = await withAnonTx((tx) => failAbandonedEmails(tx, BACKOFF_SECONDS.length));
    if (abandoned) this.log.error({ emails: abandoned }, 'e-mails abandonados na última tentativa');

    while (!this.stopping) {
      const email = await withAnonTx((tx) => claimNextEmail(tx, BACKOFF_SECONDS));
      if (!email) return;
      const { id, to_email: to, template, payload, attempts } = email;
      const fields = { email_id: id, template, attempts };
      try {
        await this.mailer.send({ id, to, ...renderTemplate(template, payload) });
      } catch (error) {
        const last = attempts >= BACKOFF_SECONDS.length;
        if (last) await withAnonTx((tx) => markEmailFailed(tx, id));
        this.log[last ? 'error' : 'warn'](
          { ...fields, ...errorCodes(error) },
          last ? 'e-mail não enviado: desistindo' : 'e-mail não enviado: vai tentar de novo',
        );
        continue;
      }
      await withAnonTx((tx) => markEmailSent(tx, id));
      this.log.info(fields, 'e-mail enviado');
    }
  }
}
