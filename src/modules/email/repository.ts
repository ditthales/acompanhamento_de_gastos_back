// Só SQL. Funções pequenas, nomeadas pelo que fazem.
import type { Tx } from '../../db/tx.js';

export interface OutboxRow {
  id: string;
  to_email: string;
  template: string;
  payload: unknown;
  /** Contando esta. */
  attempts: number;
}

export async function insertEmail(
  tx: Tx,
  to: string,
  template: string,
  payload: unknown,
): Promise<void> {
  await tx.query('INSERT INTO email_outbox (to_email, template, payload) VALUES ($1, $2, $3)', [
    to,
    template,
    JSON.stringify(payload),
  ]);
}

/**
 * Reserva o próximo e-mail que já pode sair, contando a tentativa e marcando a hora da seguinte antes
 * de enviar: se a API cair no meio, outra tentativa acontece. `SKIP LOCKED` e a hora nova impedem duas
 * instâncias de pegarem o mesmo.
 *
 * `backoffSeconds[n]` é a espera depois da tentativa `n + 1`; o tamanho da lista é o limite.
 */
export async function claimNextEmail(
  tx: Tx,
  backoffSeconds: readonly number[],
): Promise<OutboxRow | undefined> {
  const { rows } = await tx.query<OutboxRow>(
    `UPDATE email_outbox
        SET attempts = attempts + 1,
            next_attempt_at = now() + make_interval(secs => ($1::int[])[attempts + 1])
      WHERE id = (SELECT id FROM email_outbox
                   WHERE sent_at IS NULL AND failed_at IS NULL AND next_attempt_at <= now()
                     AND attempts < cardinality($1::int[])
                   ORDER BY next_attempt_at
                   LIMIT 1
                     FOR UPDATE SKIP LOCKED)
      RETURNING id, to_email::text AS to_email, template, payload, attempts`,
    [backoffSeconds],
  );
  return rows[0];
}

/** Enviado. Apaga o conteúdo, que pode ter um link secreto. */
export async function markEmailSent(tx: Tx, id: string): Promise<void> {
  await tx.query('UPDATE email_outbox SET sent_at = now(), payload = NULL WHERE id = $1', [id]);
}

/** Desiste do e-mail. Também apaga o conteúdo. */
export async function markEmailFailed(tx: Tx, id: string): Promise<void> {
  await tx.query('UPDATE email_outbox SET failed_at = now(), payload = NULL WHERE id = $1', [id]);
}

/** Desiste dos que estavam na última tentativa quando a API caiu. Devolve quantos. */
export async function failAbandonedEmails(tx: Tx, maxAttempts: number): Promise<number> {
  const { rowCount } = await tx.query(
    `UPDATE email_outbox SET failed_at = now(), payload = NULL
      WHERE sent_at IS NULL AND failed_at IS NULL AND next_attempt_at <= now() AND attempts >= $1`,
    [maxAttempts],
  );
  return rowCount ?? 0;
}
