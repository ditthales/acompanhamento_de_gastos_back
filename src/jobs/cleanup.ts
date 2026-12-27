import type { Client } from 'pg';
import { DELETION_GRACE_DAYS } from '../modules/auth/repository.js';

/** Linhas por transação, para não segurar travas por muito tempo. */
export const CLEANUP_BATCH = 1000;

const accountExpired = `u.deleted_at <= now() - interval '${DELETION_GRACE_DAYS} days'`;

interface Target {
  name: string;
  /** `SELECT` com o `id` do que já passou do prazo. */
  expired: string;
  /** Apaga os ids de `$1`. */
  remove: string;
  batch: number;
}

const rows = (table: string, where: string): Target => ({
  name: table,
  expired: `SELECT id FROM ${table} WHERE ${where}`,
  remove: `DELETE FROM ${table} WHERE id = ANY($1::uuid[])`,
  batch: CLEANUP_BATCH,
});

/** O que é apagado e quando (BE-151), na ordem em que é apagado. */
const TARGETS: Target[] = [
  {
    // Espaços em que só sobraram contas a apagar. Vêm antes delas, que são quem os identifica.
    name: 'workspaces',
    expired: `SELECT m.workspace_id AS id FROM workspace_members m JOIN users u ON u.id = m.user_id
               GROUP BY m.workspace_id HAVING bool_and(coalesce(${accountExpired}, false))`,
    remove: 'SELECT purge_workspace(id) FROM unnest($1::uuid[]) AS id',
    batch: 1,
  },
  {
    // Os e-mails na fila não apontam para a conta. O resto sai em cascata ou fica sem autor.
    name: 'users',
    expired: `SELECT u.id FROM users u WHERE ${accountExpired}`,
    remove: `WITH gone AS (DELETE FROM users WHERE id = ANY($1::uuid[]) RETURNING email)
             DELETE FROM email_outbox WHERE to_email IN (SELECT email FROM gone)`,
    batch: CLEANUP_BATCH,
  },
  rows('refresh_tokens', `expires_at <= now() - interval '30 days'`),
  rows('user_tokens', `expires_at <= now() - interval '30 days'`),
  rows('agent_grants', `least(expires_at, revoked_at) <= now() - interval '30 days'`),
  // O de renovação já trocado fica até vencer: é ele que denuncia uma cópia (BE-166).
  rows('agent_tokens', `expires_at <= now() - interval '1 day'`),
  rows('oauth_requests', `expires_at <= now() - interval '1 day'`),
  rows('oauth_codes', `expires_at <= now() - interval '1 day'`),
  rows('passkey_challenges', `expires_at <= now() - interval '1 day'`),
  rows('signup_invites', `least(expires_at, used_at) <= now() - interval '90 days'`),
  rows(
    'workspace_invitations',
    `least(expires_at, accepted_at, revoked_at) <= now() - interval '90 days'`,
  ),
  rows('email_outbox', `coalesce(sent_at, failed_at) <= now() - interval '30 days'`),
  rows('push_outbox', `coalesce(sent_at, failed_at, expires_at) <= now() - interval '30 days'`),
  {
    // Sem `id`: a chave são três colunas. A linha nunca muda, então o endereço dela serve.
    name: 'due_reminders_sent',
    expired: `SELECT ctid AS id FROM due_reminders_sent WHERE local_date <= current_date - 30`,
    remove: 'DELETE FROM due_reminders_sent WHERE ctid = ANY($1::tid[])',
    batch: CLEANUP_BATCH,
  },
  // A linha de um recorrente fica: é ela que impede o item apagado de voltar ao ciclo (BE-094).
  rows(
    'transactions',
    `deleted_at <= now() - interval '90 days' AND recurring_template_id IS NULL`,
  ),
  // O parcelamento excluído sai depois das parcelas, que apontam para ele (BE-178).
  rows(
    'installment_plans',
    `deleted_at <= now() - interval '90 days'
       AND NOT EXISTS (SELECT 1 FROM transactions t WHERE t.installment_plan_id = installment_plans.id)`,
  ),
  {
    name: 'audit_log',
    expired: `SELECT id FROM audit_log WHERE at <= now() - interval '24 months'`,
    remove: 'DELETE FROM audit_log WHERE id = ANY($1::bigint[])',
    batch: CLEANUP_BATCH,
  },
];

/**
 * Apaga o que passou do prazo e devolve quantos saíram de cada tabela. Com `dryRun`, só conta.
 * Precisa de uma conexão de `app_owner`: a limpeza vale para todos os espaços e entra em ciclo
 * fechado.
 */
export async function cleanup(
  client: Pick<Client, 'query'>,
  { dryRun = false } = {},
): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const target of TARGETS) {
    counts[target.name] = dryRun ? await count(client, target) : await purge(client, target);
  }
  return counts;
}

async function count(client: Pick<Client, 'query'>, { expired }: Target): Promise<number> {
  const { rows } = await client.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM (${expired}) x`,
  );
  return rows[0]!.n;
}

async function purge(client: Pick<Client, 'query'>, target: Target): Promise<number> {
  for (let total = 0; ;) {
    await client.query('BEGIN');
    try {
      await client.query(`SELECT set_config('app.purge', 'on', true)`);
      const { rows } = await client.query<{ id: string }>(
        `${target.expired} LIMIT ${target.batch}`,
      );
      if (rows.length > 0) await client.query(target.remove, [rows.map((r) => r.id)]);
      await client.query('COMMIT');
      total += rows.length;
      if (rows.length < target.batch) return total;
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    }
  }
}
