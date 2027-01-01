import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runner } from 'node-pg-migrate';
import { describe, expect, it } from 'vitest';
import { asOwner, resetDb } from '../helpers/db.js';
import {
  makeAccount,
  makeCycle,
  makeGoal,
  makePerson,
  makeRegisteredUser,
  makeTransaction,
} from '../helpers/factories.js';
import { workerDb } from '../helpers/worker-db.js';

const migrationsDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../migrations',
);

/**
 * Colunas das tabelas da modelagem, seção 11.1. Ao mudar o esquema, atualizar aqui e na
 * modelagem (repositório de documentação): o teste pega coluna esquecida ou sobrando.
 */
const expectedColumns: Record<string, string[]> = {
  // Autenticação (BE-003): fora da modelagem de propósito (seção 4.1).
  auth_credentials: ['user_id', 'password_hash', 'updated_at'],
  refresh_tokens: [
    'id',
    'user_id',
    'family_id',
    'token_hash',
    'user_agent',
    'created_at',
    'expires_at',
    'used_at',
    'revoked_at',
  ],
  users: [
    'id',
    'email',
    'display_name',
    'locale',
    'timezone',
    'created_at',
    'updated_at',
    'deleted_at',
    'email_verified_at',
    'is_demo',
    'default_workspace_id',
  ],
  workspaces: ['id', 'name', 'currency', 'created_by', 'created_at', 'updated_at', 'archived_at'],
  workspace_members: ['workspace_id', 'user_id', 'role', 'created_at'],
  workspace_invitations: [
    'id',
    'workspace_id',
    'email',
    'access',
    'person_id',
    'token_hash',
    'invited_by',
    'created_at',
    'expires_at',
    'accepted_at',
    'accepted_by',
    'revoked_at',
  ],
  people: [
    'id',
    'workspace_id',
    'name',
    'is_self',
    'linked_user_id',
    'notes',
    'created_at',
    'archived_at',
  ],
  accounts: [
    'id',
    'workspace_id',
    'name',
    'kind',
    'institution',
    'closing_day',
    'due_day',
    'credit_limit_cents',
    'color',
    'sort_order',
    'created_at',
    'archived_at',
  ],
  categories: [
    'id',
    'workspace_id',
    'parent_id',
    'code',
    'name',
    'scope',
    'color',
    'sort_order',
    'created_at',
    'archived_at',
  ],
  cycles: [
    'id',
    'workspace_id',
    'label',
    'reference_month',
    'start_date',
    'end_date',
    'status',
    'notes',
    'created_at',
    'closed_at',
    'bank_balance_cents',
    'bank_balance_settled_cents',
  ],
  account_statements: [
    'id',
    'workspace_id',
    'account_id',
    'cycle_id',
    'closing_date',
    'due_date',
    'settled_at',
    'settled_amount_cents',
    'created_at',
    'custom_dates',
    'closed_on',
    'closed_amount_cents',
  ],
  split_rules: ['id', 'workspace_id', 'name', 'method', 'created_at', 'archived_at'],
  split_rule_participants: [
    'workspace_id',
    'split_rule_id',
    'person_id',
    'percent',
    'income_cents',
  ],
  installment_plans: [
    'id',
    'workspace_id',
    'account_id',
    'category_id',
    'split_rule_id',
    'description',
    'installment_amount_cents',
    'installments_count',
    'first_reference_month',
    'total_amount_cents',
    'purchase_date',
    'created_at',
    'cancelled_at',
    'first_installment_amount_cents',
    'type',
    'counterparty_person_id',
    'due_day',
    'deleted_at',
  ],
  installment_plan_shares: ['workspace_id', 'installment_plan_id', 'person_id', 'amount_cents'],
  recurring_template_shares: ['workspace_id', 'recurring_template_id', 'person_id', 'amount_cents'],
  recurring_templates: [
    'id',
    'workspace_id',
    'type',
    'description',
    'amount_cents',
    'account_id',
    'category_id',
    'counterparty_person_id',
    'split_rule_id',
    'day_of_month',
    'starts_on_month',
    'ends_on_month',
    'created_at',
    'archived_at',
  ],
  transactions: [
    'id',
    'workspace_id',
    'cycle_id',
    'type',
    'account_id',
    'category_id',
    'description',
    'amount_cents',
    'occurred_on',
    'due_date',
    'settled_at',
    'counterparty_person_id',
    'split_rule_id',
    'installment_plan_id',
    'installment_number',
    'recurring_template_id',
    'notes',
    'created_by',
    'created_at',
    'updated_at',
    'deleted_at',
    'paid_by_person_id',
    'custom_dates',
    'custom_amount',
  ],
  transaction_shares: ['workspace_id', 'transaction_id', 'person_id', 'amount_cents'],
  settlements: [
    'id',
    'workspace_id',
    'person_id',
    'cycle_id',
    'account_id',
    'amount_cents',
    'settled_on',
    'notes',
    'created_at',
  ],
  balance_carryovers: [
    'id',
    'workspace_id',
    'person_id',
    'account_id',
    'from_cycle_id',
    'to_cycle_id',
    'amount_cents',
    'created_at',
  ],
  person_cycle_agreements: ['workspace_id', 'person_id', 'cycle_id', 'amount_cents', 'updated_at'],
  goals: [
    'id',
    'workspace_id',
    'name',
    'target_cents',
    'initial_balance_cents',
    'monthly_contribution_cents',
    'target_date',
    'color',
    'notes',
    'created_at',
    'archived_at',
  ],
  goal_cycle_plans: ['workspace_id', 'goal_id', 'cycle_id', 'planned_cents'],
  goal_movements: [
    'id',
    'workspace_id',
    'goal_id',
    'kind',
    'cycle_id',
    'amount_cents',
    'occurred_on',
    'notes',
    'created_at',
  ],
  prepaid_cards: [
    'id',
    'workspace_id',
    'name',
    'color',
    'topup_cents',
    'topup_day',
    'created_at',
    'archived_at',
  ],
  prepaid_movements: [
    'id',
    'workspace_id',
    'card_id',
    'kind',
    'amount_cents',
    'occurred_on',
    'description',
    'created_at',
  ],
  prepaid_card_shares: ['workspace_id', 'card_id', 'person_id', 'show_movements', 'created_at'],
  audit_log: [
    'id',
    'workspace_id',
    'user_id',
    'source',
    'grant_id',
    'grant_name',
    'request_id',
    'table_name',
    'row_id',
    'action',
    'item',
    'before',
    'after',
    'at',
  ],
  budgets: ['id', 'workspace_id', 'category_id', 'cycle_id', 'amount_cents', 'updated_at'],
  budget_closures: ['workspace_id', 'cycle_id', 'category_id', 'closed_at', 'id'],
  push_subscriptions: [
    'id',
    'user_id',
    'session_id',
    'endpoint',
    'p256dh',
    'auth',
    'created_at',
    'last_seen_at',
  ],
  push_outbox: [
    'id',
    'subscription_id',
    'payload',
    'topic',
    'expires_at',
    'attempts',
    'next_attempt_at',
    'sent_at',
    'failed_at',
    'created_at',
  ],
  notification_preferences: [
    'user_id',
    'due_reminders',
    'hour',
    'days_before',
    'include_income',
    'show_details',
    'updated_at',
  ],
  passkeys: [
    'id',
    'user_id',
    'credential_id',
    'public_key',
    'sign_count',
    'transports',
    'name',
    'created_at',
    'last_used_at',
  ],
  passkey_challenges: ['id', 'challenge_hash', 'user_id', 'expires_at'],
  due_reminders_sent: ['user_id', 'workspace_id', 'local_date', 'created_at'],
  email_outbox: [
    'id',
    'to_email',
    'template',
    'payload',
    'attempts',
    'next_attempt_at',
    'sent_at',
    'failed_at',
    'created_at',
  ],
  agent_grants: [
    'id',
    'workspace_id',
    'user_id',
    'kind',
    'name',
    'scopes',
    'token_hash',
    'created_at',
    'expires_at',
    'last_used_at',
    'revoked_at',
    'client_id',
  ],
  agent_tokens: ['id', 'grant_id', 'kind', 'token_hash', 'created_at', 'expires_at', 'used_at'],
  oauth_requests: [
    'id',
    'client_id',
    'client_name',
    'redirect_uri',
    'state',
    'code_challenge',
    'resource',
    'scopes',
    'created_at',
    'expires_at',
  ],
  oauth_codes: [
    'id',
    'code_hash',
    'client_id',
    'client_name',
    'redirect_uri',
    'code_challenge',
    'workspace_id',
    'user_id',
    'scopes',
    'created_at',
    'expires_at',
    'used_at',
    'grant_id',
  ],
  user_tokens: [
    'id',
    'user_id',
    'purpose',
    'email',
    'token_hash',
    'created_at',
    'expires_at',
    'used_at',
  ],
  signup_invites: ['id', 'code_hash', 'email', 'created_at', 'expires_at', 'used_at', 'used_by'],
};

const expectedViews = [
  'cycle_budgets',
  'cycle_category_budgets',
  'cycle_category_totals',
  'cycle_checklist',
  'cycle_settled',
  'cycle_summary',
  'general_budget_entries',
  'goal_cycle_totals',
  'goal_status',
  'person_cycle_balances',
  'person_cycle_deferred',
  'person_cycle_expected',
  'person_entries',
  'prepaid_card_status',
  'statement_totals',
  'transactions_effective',
];

const expectedFunctions = [
  'accept_invitation',
  'assert_cycle_open',
  'audit_change',
  'bootstrap_user',
  'create_my_workspace',
  'create_workspace',
  'current_app_user',
  'drop_prepaid_shares',
  'due_reminder_targets',
  'find_invitation',
  'guard_carryover_target',
  'guard_cycle_closed',
  'installment_status',
  'is_member',
  'my_debt_cycle_balances',
  'my_debt_cycle_items',
  'my_debt_cycles',
  'my_debt_items',
  'my_debts',
  'my_prepaid_cards',
  'my_prepaid_movements',
  'my_workspaces',
  'plan_self_ratio',
  'purge_workspace',
  'remove_member',
  'self_ratio',
  'set_updated_at',
  'split_rule_ratios',
];

async function listColumns(): Promise<string[]> {
  const { rows } = await asOwner<{ col: string }>(
    `SELECT c.table_name || '.' || c.column_name AS col
       FROM information_schema.columns c
       JOIN information_schema.tables t
         ON t.table_schema = c.table_schema AND t.table_name = c.table_name
      WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE'
        AND c.table_name <> 'pgmigrations'
      ORDER BY 1`,
  );
  return rows.map((r) => r.col);
}

async function migrate(direction: 'up' | 'down', count = Infinity) {
  await runner({
    databaseUrl: workerDb('migrationDatabaseUrl'),
    dir: migrationsDir,
    migrationsTable: 'pgmigrations',
    direction,
    count,
    log: () => {},
  });
}

describe('esquema do MVP (BE-002, BE-003)', () => {
  it('as colunas batem com a modelagem, seção 11.1', async () => {
    const expected = Object.entries(expectedColumns)
      .flatMap(([table, cols]) => cols.map((col) => `${table}.${col}`))
      .sort();
    expect(await listColumns()).toEqual(expected);
  });

  it('cria as views e funções da seção 11.2 e 11.3', async () => {
    const views = await asOwner<{ name: string; options: string[] | null }>(
      `SELECT c.relname AS name, c.reloptions AS options
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind = 'v' ORDER BY 1`,
    );
    expect(views.rows.map((v) => v.name)).toEqual(expectedViews);
    for (const view of views.rows) {
      expect(view.options, view.name).toContain('security_invoker=true');
    }

    const functions = await asOwner<{ name: string }>(
      `SELECT DISTINCT p.proname AS name
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         LEFT JOIN pg_depend d ON d.objid = p.oid AND d.deptype = 'e'
        WHERE n.nspname = 'public' AND d.objid IS NULL ORDER BY 1`,
    );
    expect(functions.rows.map((f) => f.name)).toEqual(expectedFunctions);
  });

  it('as extensões citext, btree_gist e unaccent estão instaladas', async () => {
    const { rows } = await asOwner<{ extname: string }>(
      `SELECT extname FROM pg_extension WHERE extname <> 'plpgsql' ORDER BY 1`,
    );
    expect(rows.map((r) => r.extname)).toEqual(['btree_gist', 'citext', 'unaccent']);
  });

  it('migrate:down até zero e migrate:up de novo (ida e volta)', async () => {
    const before = await listColumns();

    await migrate('down');
    const empty = await asOwner<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind IN ('r', 'v') AND c.relname <> 'pgmigrations'`,
    );
    expect(empty.rows[0]!.n).toBe(0);
    const types = await asOwner(`SELECT 1 FROM pg_type WHERE typname = 'workspace_role'`);
    expect(types.rowCount).toBe(0);

    await migrate('up');
    expect(await listColumns()).toEqual(before);

    // As permissões do app_user voltam junto.
    const grants = await asOwner<{ ok: boolean }>(
      `SELECT has_table_privilege('app_user', 'transactions', 'SELECT, INSERT, UPDATE, DELETE')
          AND has_table_privilege('app_user', 'cycle_summary', 'SELECT')
          AND has_table_privilege('app_user', 'refresh_tokens', 'SELECT, INSERT, UPDATE, DELETE')
          AND has_function_privilege('app_user', 'bootstrap_user(citext, text, text)', 'EXECUTE')
          AND NOT has_function_privilege('public', 'bootstrap_user(citext, text, text)', 'EXECUTE')
            AS ok`,
    );
    expect(grants.rows[0]!.ok).toBe(true);
  });

  it('voltar a 031 mantém como receita avulsa a parcela que uma pessoa pagou (BE-175)', async () => {
    await resetDb();
    const { workspaceId } = await makeRegisteredUser();
    const ws = { id: workspaceId };
    const cycle = await makeCycle(ws, { start_date: '2026-12-05', end_date: '2027-01-04' });
    const bia = await makePerson(ws, { name: 'Bia' });
    const { rows } = await asOwner<{ id: string }>(
      `INSERT INTO installment_plans (workspace_id, type, counterparty_person_id, description,
                                      installment_amount_cents, installments_count, first_reference_month)
       VALUES ($1, 'income', $2, 'Empréstimo', 10000, 10, '2026-12-01') RETURNING id`,
      [ws.id, bia.id],
    );
    const t = await makeTransaction(ws, { cycle, type: 'income', amount_cents: 10000 });
    await asOwner(
      'UPDATE transactions SET installment_plan_id = $2, installment_number = 1 WHERE id = $1',
      [t.id, rows[0]!.id],
    );
    await asOwner(`UPDATE cycles SET status = 'closed' WHERE id = $1`, [cycle.id]);

    // Quantas migrações da 031 em diante.
    const later = await asOwner(`SELECT 1 FROM pgmigrations WHERE name >= '031'`);
    try {
      await migrate('down', later.rowCount!);
      const kept = await asOwner(
        'SELECT type::text AS type, installment_plan_id FROM transactions WHERE id = $1',
        [t.id],
      );
      expect(kept.rows).toEqual([{ type: 'income', installment_plan_id: null }]);
    } finally {
      await migrate('up');
    }
    await resetDb();
  });

  it('voltar a 032 solta a parcela sem conta e tira a pessoa do plano com conta (BE-177)', async () => {
    await resetDb();
    const { workspaceId } = await makeRegisteredUser();
    const ws = { id: workspaceId };
    const cycle = await makeCycle(ws, { start_date: '2026-12-05', end_date: '2027-01-04' });
    const mae = await makePerson(ws, { name: 'Mãe' });
    const checking = await makeAccount(ws, { name: 'Corrente' });
    const plan = async (accountId: string | null) =>
      (
        await asOwner<{ id: string }>(
          `INSERT INTO installment_plans (workspace_id, account_id, counterparty_person_id, due_day,
                                          description, installment_amount_cents, installments_count,
                                          first_reference_month)
           VALUES ($1, $2, $3, 10, 'iPhone', 30000, 24, '2026-12-01') RETURNING id`,
          [ws.id, accountId, mae.id],
        )
      ).rows[0]!.id;
    const loose = await plan(null);
    const kept = await plan(checking.id);
    const t = await makeTransaction(ws, { cycle, amount_cents: 30000 });
    await asOwner(
      `UPDATE transactions SET installment_plan_id = $2, installment_number = 1,
                               counterparty_person_id = $3 WHERE id = $1`,
      [t.id, loose, mae.id],
    );
    await asOwner(`UPDATE cycles SET status = 'closed' WHERE id = $1`, [cycle.id]);

    // Quantas migrações da 032 em diante.
    const later = await asOwner(`SELECT 1 FROM pgmigrations WHERE name >= '032'`);
    try {
      await migrate('down', later.rowCount!);
      const plans = await asOwner(
        `SELECT id, counterparty_person_id, due_day FROM installment_plans WHERE workspace_id = $1`,
        [ws.id],
      );
      expect(plans.rows).toEqual([{ id: kept, counterparty_person_id: null, due_day: null }]);
      const tx = await asOwner(
        'SELECT installment_plan_id, counterparty_person_id FROM transactions WHERE id = $1',
        [t.id],
      );
      expect(tx.rows).toEqual([{ installment_plan_id: null, counterparty_person_id: mae.id }]);
    } finally {
      await migrate('up');
    }
    await resetDb();
  });

  it('voltar a 056 põe o ajuste no saldo inicial e dá um alvo a quem não tem (BE-215)', async () => {
    await resetDb();
    const { workspaceId } = await makeRegisteredUser();
    const goal = await makeGoal(
      { id: workspaceId },
      { target_cents: null, initial_balance_cents: 1000 },
    );
    await asOwner(
      `INSERT INTO goal_movements (workspace_id, goal_id, kind, amount_cents, occurred_on)
       VALUES ($1, $2, 'adjustment', 250, '2026-12-30')`,
      [workspaceId, goal.id],
    );
    const later = await asOwner(`SELECT 1 FROM pgmigrations WHERE name >= '056'`);
    try {
      await migrate('down', later.rowCount!);
      const { rows } = await asOwner(
        `SELECT target_cents::int, initial_balance_cents::int, balance_cents::int FROM goal_status
          WHERE id = $1`,
        [goal.id],
      );
      expect(rows).toEqual([
        { target_cents: 1250, initial_balance_cents: 1250, balance_cents: 1250 },
      ]);
    } finally {
      await migrate('up');
    }
    await resetDb();
  });
});
