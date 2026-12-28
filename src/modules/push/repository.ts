// Só SQL. Funções pequenas, nomeadas pelo que fazem. As tabelas não têm RLS: toda consulta das rotas
// filtra por pessoa.
import type { Tx } from '../../db/tx.js';
import type { IsoDate } from '../../lib/dates.js';
import type { NotificationPreferencesBody, UpdatePreferencesInput } from './schemas.js';

/**
 * Guarda o aparelho para esta pessoa, sem tirá-lo das outras contas logadas nele (BE-213). As de sessão que
 * já acabou saem: senão, os avisos de quem deixou de usar o aparelho chegariam a quem o usa agora.
 */
export async function upsertSubscription(
  tx: Tx,
  s: {
    userId: string;
    sessionId: string | undefined;
    endpoint: string;
    p256dh: string;
    auth: string;
  },
): Promise<void> {
  await tx.query(
    `DELETE FROM push_subscriptions s
      WHERE s.endpoint = $1 AND s.user_id <> $2
        AND NOT EXISTS (SELECT 1 FROM refresh_tokens t
                         WHERE t.family_id = s.session_id AND t.revoked_at IS NULL
                           AND t.expires_at > now())`,
    [s.endpoint, s.userId],
  );
  await tx.query(
    `INSERT INTO push_subscriptions (user_id, session_id, endpoint, p256dh, auth)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (endpoint, user_id) DO UPDATE
        SET session_id = excluded.session_id, p256dh = excluded.p256dh, auth = excluded.auth,
            last_seen_at = now()`,
    [s.userId, s.sessionId ?? null, s.endpoint, s.p256dh, s.auth],
  );
}

/** Deixa só os `max` aparelhos usados por último. */
export async function trimSubscriptions(tx: Tx, userId: string, max: number): Promise<void> {
  await tx.query(
    `DELETE FROM push_subscriptions
      WHERE id IN (SELECT id FROM push_subscriptions WHERE user_id = $1
                    ORDER BY last_seen_at DESC, created_at DESC, id OFFSET $2)`,
    [userId, max],
  );
}

export async function deleteSubscription(tx: Tx, userId: string, endpoint: string): Promise<void> {
  await tx.query('DELETE FROM push_subscriptions WHERE user_id = $1 AND endpoint = $2', [
    userId,
    endpoint,
  ]);
}

/** O aparelho da sessão que acabou. */
export async function deleteSessionSubscriptions(tx: Tx, sessionId: string): Promise<void> {
  await tx.query('DELETE FROM push_subscriptions WHERE session_id = $1', [sessionId]);
}

/** Os aparelhos da pessoa, menos o da sessão `keepSessionId`, se houver. */
export async function deleteOtherSubscriptions(
  tx: Tx,
  userId: string,
  keepSessionId: string | undefined,
): Promise<void> {
  await tx.query(
    `DELETE FROM push_subscriptions
      WHERE user_id = $1 AND ($2::uuid IS NULL OR session_id IS DISTINCT FROM $2::uuid)`,
    [userId, keepSessionId ?? null],
  );
}

export interface PushTarget {
  endpoint: string;
  p256dh: string;
  auth: string;
}

/** Tira da fila as que ainda não saíram com o mesmo assunto: a nova as substitui. */
const REPLACE = `
  DELETE FROM push_outbox
   WHERE sent_at IS NULL AND failed_at IS NULL AND topic = $2
     AND subscription_id IN (SELECT id FROM push_subscriptions WHERE user_id = $1
                                AND ($3::text IS NULL OR endpoint = $3))`;

/** Uma linha para cada aparelho da pessoa, ou só para o do `endpoint`. Devolve quantas. */
export async function insertPush(
  tx: Tx,
  userId: string,
  push: { payload: unknown; topic: string | undefined; expiresAt: Date; endpoint?: string },
): Promise<number> {
  const endpoint = push.endpoint ?? null;
  if (push.topic) await tx.query(REPLACE, [userId, push.topic, endpoint]);
  const { rowCount } = await tx.query(
    `INSERT INTO push_outbox (subscription_id, payload, topic, expires_at)
     SELECT id, $2, $3, $4 FROM push_subscriptions
      WHERE user_id = $1 AND ($5::text IS NULL OR endpoint = $5)`,
    [userId, JSON.stringify(push.payload), push.topic ?? null, push.expiresAt, endpoint],
  );
  return rowCount ?? 0;
}

export interface PushRow extends PushTarget {
  id: string;
  user_id: string;
  /** O nome de quem é o aviso, se o aparelho tem mais de uma conta (BE-213). */
  account_name: string | null;
  payload: unknown;
  topic: string | null;
  /** Segundos até vencer. */
  ttl: number;
  /** Contando esta. */
  attempts: number;
}

/** Reserva a próxima, como `claimNextEmail`: se a API cair no meio, outra tentativa acontece. */
export async function claimNextPush(
  tx: Tx,
  backoffSeconds: readonly number[],
): Promise<PushRow | undefined> {
  const { rows } = await tx.query<PushRow>(
    `UPDATE push_outbox o
        SET attempts = o.attempts + 1,
            next_attempt_at = now() + make_interval(secs => ($1::int[])[o.attempts + 1])
       FROM push_subscriptions s JOIN users u ON u.id = s.user_id
      WHERE s.id = o.subscription_id
        AND o.id = (SELECT id FROM push_outbox
                     WHERE sent_at IS NULL AND failed_at IS NULL AND next_attempt_at <= now()
                       AND expires_at > now() AND attempts < cardinality($1::int[])
                     ORDER BY next_attempt_at
                     LIMIT 1
                       FOR UPDATE SKIP LOCKED)
      RETURNING o.id, s.user_id, o.payload, o.topic, o.attempts,
                ceil(extract(epoch FROM o.expires_at - now()))::int AS ttl,
                s.endpoint, s.p256dh, s.auth,
                CASE WHEN EXISTS (SELECT 1 FROM push_subscriptions other
                                   WHERE other.endpoint = s.endpoint AND other.user_id <> s.user_id)
                     THEN u.display_name END AS account_name`,
    [backoffSeconds],
  );
  return rows[0];
}

/** Enviada. Apaga o conteúdo. */
export async function markPushSent(tx: Tx, id: string): Promise<void> {
  await tx.query('UPDATE push_outbox SET sent_at = now(), payload = NULL WHERE id = $1', [id]);
}

/** Desiste. Também apaga o conteúdo. */
export async function markPushFailed(tx: Tx, id: string): Promise<void> {
  await tx.query('UPDATE push_outbox SET failed_at = now(), payload = NULL WHERE id = $1', [id]);
}

/** O serviço pediu para esperar: a próxima tentativa não vem antes disso. */
export async function delayPush(tx: Tx, id: string, seconds: number): Promise<void> {
  await tx.query(
    `UPDATE push_outbox
        SET next_attempt_at = greatest(next_attempt_at, now() + make_interval(secs => $2))
      WHERE id = $1`,
    [id, seconds],
  );
}

/** O aparelho não existe mais, para nenhuma conta. O que havia na fila para ele sai em cascata. */
export async function deleteDevice(tx: Tx, endpoint: string): Promise<void> {
  await tx.query('DELETE FROM push_subscriptions WHERE endpoint = $1', [endpoint]);
}

/** Desiste das que venceram e das que estavam na última tentativa quando a API caiu. Devolve quantas. */
export async function failStalePushes(tx: Tx, maxAttempts: number): Promise<number> {
  const { rowCount } = await tx.query(
    `UPDATE push_outbox SET failed_at = now(), payload = NULL
      WHERE sent_at IS NULL AND failed_at IS NULL
        AND (expires_at <= now() OR (next_attempt_at <= now() AND attempts >= $1))`,
    [maxAttempts],
  );
  return rowCount ?? 0;
}

/** Um espaço de quem pode receber lembrete (BE-202). */
export interface ReminderTarget {
  user_id: string;
  workspace_id: string;
  timezone: string;
  hour: number;
  /** O último dia já verificado, no fuso da pessoa. */
  last_date: IsoDate | null;
}

export async function listReminderTargets(tx: Tx): Promise<ReminderTarget[]> {
  const { rows } = await tx.query<ReminderTarget>(
    'SELECT * FROM due_reminder_targets() ORDER BY user_id, workspace_id',
  );
  return rows;
}

/**
 * Reserva o dia nesses espaços e devolve os que ninguém tinha reservado. Outra instância que tente ao
 * mesmo tempo espera esta transação acabar.
 */
export async function claimReminders(
  tx: Tx,
  userId: string,
  workspaceIds: readonly string[],
  localDate: IsoDate,
): Promise<string[]> {
  const { rows } = await tx.query<{ workspace_id: string }>(
    `INSERT INTO due_reminders_sent (user_id, workspace_id, local_date)
     SELECT $1, w, $3 FROM unnest($2::uuid[]) AS w ORDER BY w
     ON CONFLICT DO NOTHING
     RETURNING workspace_id`,
    [userId, workspaceIds, localDate],
  );
  return rows.map((r) => r.workspace_id);
}

const PREFERENCES = 'due_reminders, hour, days_before, include_income, show_details';

export async function findPreferences(
  tx: Tx,
  userId: string,
): Promise<NotificationPreferencesBody | undefined> {
  const { rows } = await tx.query<NotificationPreferencesBody>(
    `SELECT ${PREFERENCES} FROM notification_preferences WHERE user_id = $1`,
    [userId],
  );
  return rows[0];
}

/** Muda só os campos dados. Na primeira vez, os outros nascem com o padrão do banco. */
export async function updatePreferences(
  tx: Tx,
  userId: string,
  fields: UpdatePreferencesInput,
): Promise<NotificationPreferencesBody> {
  await tx.query(
    'INSERT INTO notification_preferences (user_id) VALUES ($1) ON CONFLICT DO NOTHING',
    [userId],
  );
  const { rows } = await tx.query<NotificationPreferencesBody>(
    `UPDATE notification_preferences
        SET due_reminders  = coalesce($2, due_reminders),
            hour           = coalesce($3, hour),
            days_before    = coalesce($4, days_before),
            include_income = coalesce($5, include_income),
            show_details   = coalesce($6, show_details),
            updated_at     = now()
      WHERE user_id = $1
  RETURNING ${PREFERENCES}`,
    [
      userId,
      fields.due_reminders ?? null,
      fields.hour ?? null,
      fields.days_before ?? null,
      fields.include_income ?? null,
      fields.show_details ?? null,
    ],
  );
  return rows[0]!;
}
