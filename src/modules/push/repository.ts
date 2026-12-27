// Só SQL. Funções pequenas, nomeadas pelo que fazem. As tabelas não têm RLS: toda consulta das rotas
// filtra por pessoa.
import type { Tx } from '../../db/tx.js';
import type { NotificationPreferencesBody, UpdatePreferencesInput } from './schemas.js';

/** Guarda o aparelho. O mesmo endereço é um aparelho só: se era de outra pessoa, passa para esta. */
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
    `INSERT INTO push_subscriptions (user_id, session_id, endpoint, p256dh, auth)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (endpoint) DO UPDATE
        SET user_id = excluded.user_id, session_id = excluded.session_id,
            p256dh = excluded.p256dh, auth = excluded.auth, last_seen_at = now(),
            created_at = CASE WHEN push_subscriptions.user_id = excluded.user_id
                              THEN push_subscriptions.created_at ELSE now() END`,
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
