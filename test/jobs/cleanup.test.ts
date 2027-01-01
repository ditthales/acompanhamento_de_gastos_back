import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, CLEANUP_BATCH } from '../../src/jobs/cleanup.js';
import { applyRecurring } from '../../src/modules/recurring/apply.js';
import { asAppUser, asOwner, resetDb } from '../helpers/db.js';
import {
  addMember,
  makeAccount,
  makeCycle,
  makeGoal,
  makeGoalPlan,
  makeInstallmentPlan,
  makePerson,
  makeRecurringTemplate,
  makeRegisteredUser,
  makeTransaction,
  type TestUser,
} from '../helpers/factories.js';
import { fillWorkspace } from '../helpers/fill-workspace.js';
import { workerDb } from '../helpers/worker-db.js';

/** Conexão de `app_owner`, como a do job. */
let owner: pg.Client;

beforeAll(async () => {
  owner = new pg.Client({ connectionString: workerDb('migrationDatabaseUrl') });
  await owner.connect();
});
afterAll(async () => {
  await owner.end();
});

const NOTHING = {
  workspaces: 0,
  users: 0,
  refresh_tokens: 0,
  user_tokens: 0,
  agent_grants: 0,
  agent_tokens: 0,
  oauth_requests: 0,
  oauth_codes: 0,
  passkey_challenges: 0,
  signup_invites: 0,
  workspace_invitations: 0,
  email_outbox: 0,
  push_outbox: 0,
  due_reminders_sent: 0,
  transactions: 0,
  installment_plans: 0,
  audit_log: 0,
};

const count = async (table: string, where = 'true', params: unknown[] = []) =>
  (await asOwner<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE ${where}`, params))
    .rows[0]!.n;

describe('limpeza diária (BE-151)', () => {
  let ana: Awaited<ReturnType<typeof makeRegisteredUser>>;
  let ws: { id: string };

  beforeEach(async () => {
    await resetDb();
    ana = await makeRegisteredUser({ email: 'ana@exemplo.com' });
    ws = { id: ana.workspaceId };
  });

  const deleteAccount = (user: Pick<TestUser, 'id'>, daysAgo: number) =>
    asOwner(`UPDATE users SET deleted_at = now() - make_interval(days => $2) WHERE id = $1`, [
      user.id,
      daysAgo,
    ]);

  describe('cada prazo, um dia antes e um dia depois', () => {
    const cases: [string, number, (days: number) => Promise<unknown>][] = [
      [
        'refresh_tokens',
        30,
        (days) =>
          asOwner(
            `INSERT INTO refresh_tokens (user_id, family_id, token_hash, expires_at)
             VALUES ($1, gen_random_uuid(), '\\x01', now() - make_interval(days => $2))`,
            [ana.id, days],
          ),
      ],
      [
        'user_tokens',
        30,
        (days) =>
          asOwner(
            `INSERT INTO user_tokens (user_id, purpose, email, token_hash, expires_at)
             VALUES ($1, 'password_reset', 'ana@exemplo.com', '\\x01',
                     now() - make_interval(days => $2))`,
            [ana.id, days],
          ),
      ],
      [
        'signup_invites',
        90,
        (days) =>
          asOwner(
            `INSERT INTO signup_invites (code_hash, expires_at)
             VALUES ('\\x01', now() - make_interval(days => $1))`,
            [days],
          ),
      ],
      [
        'signup_invites',
        90,
        (days) =>
          asOwner(
            `INSERT INTO signup_invites (code_hash, expires_at, used_at, used_by)
             VALUES ('\\x01', now() + interval '7 days', now() - make_interval(days => $1), $2)`,
            [days, ana.id],
          ),
      ],
      ...(['expires_at', 'accepted_at', 'revoked_at'] as const).map(
        (column): [string, number, (days: number) => Promise<unknown>] => [
          'workspace_invitations',
          90,
          (days) =>
            asOwner(
              `INSERT INTO workspace_invitations (workspace_id, email, access, token_hash, invited_by,
                                                  expires_at, accepted_at, revoked_at)
               VALUES ($1, 'x@exemplo.com', 'viewer', '\\x01', $2, now() - make_interval(days => $3),
                       now() - make_interval(days => $4), now() - make_interval(days => $5))`,
              [
                ws.id,
                ana.id,
                column === 'expires_at' ? days : -7,
                column === 'accepted_at' ? days : null,
                column === 'revoked_at' ? days : null,
              ],
            ),
        ],
      ),
      ...(['expires_at', 'revoked_at'] as const).map(
        (column): [string, number, (days: number) => Promise<unknown>] => [
          'agent_grants',
          30,
          (days) =>
            asOwner(
              `INSERT INTO agent_grants (workspace_id, user_id, kind, name, scopes, token_hash,
                                         expires_at, revoked_at)
               VALUES ($1, $2, 'token', 'x', ARRAY['finance:read'], '\\x01',
                       now() + make_interval(days => $3), now() - make_interval(days => $4))`,
              column === 'expires_at' ? [ws.id, ana.id, -days, null] : [ws.id, ana.id, 90, days],
            ),
        ],
      ),
      [
        'agent_tokens',
        1,
        (days) =>
          asOwner(
            `WITH g AS (
               INSERT INTO agent_grants (workspace_id, user_id, kind, name, client_id, scopes, expires_at)
               VALUES ($1, $2, 'oauth', 'x', 'x', ARRAY['finance:read'], now() + interval '30 days')
               RETURNING id)
             INSERT INTO agent_tokens (grant_id, kind, token_hash, expires_at)
             SELECT id, 'access', '\\x01', now() - make_interval(days => $3) FROM g`,
            [ws.id, ana.id, days],
          ),
      ],
      [
        'oauth_requests',
        1,
        (days) =>
          asOwner(
            `INSERT INTO oauth_requests (client_id, client_name, redirect_uri, state, code_challenge,
                                         resource, scopes, expires_at)
             VALUES ('x', 'x', 'x', 'x', 'x', 'x', ARRAY['finance:read'],
                     now() - make_interval(days => $1))`,
            [days],
          ),
      ],
      [
        'oauth_codes',
        1,
        (days) =>
          asOwner(
            `INSERT INTO oauth_codes (code_hash, client_id, client_name, redirect_uri, code_challenge,
                                      workspace_id, user_id, scopes, expires_at)
             VALUES ('\\x01', 'x', 'x', 'x', 'x', $1, $2, ARRAY['finance:read'],
                     now() - make_interval(days => $3))`,
            [ws.id, ana.id, days],
          ),
      ],
      ...(['sent_at', 'failed_at'] as const).map(
        (column): [string, number, (days: number) => Promise<unknown>] => [
          'email_outbox',
          30,
          (days) =>
            asOwner(
              `INSERT INTO email_outbox (to_email, template, ${column})
               VALUES ('x@exemplo.com', 'test', now() - make_interval(days => $1))`,
              [days],
            ),
        ],
      ),
      ...(['sent_at', 'failed_at', 'expires_at'] as const).map(
        (column): [string, number, (days: number) => Promise<unknown>] => [
          'push_outbox',
          30,
          (days) =>
            asOwner(
              `WITH s AS (INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth)
                          VALUES ($2, 'https://exemplo.com/' || $1::int, 'x', 'x') RETURNING id)
               INSERT INTO push_outbox (subscription_id, expires_at, sent_at, failed_at)
               SELECT id, now() - make_interval(days => $1::int),
                      CASE $3 WHEN 'sent_at' THEN now() - make_interval(days => $1::int) END,
                      CASE $3 WHEN 'failed_at' THEN now() - make_interval(days => $1::int) END FROM s`,
              [days, ana.id, column],
            ),
        ],
      ),
      [
        'passkey_challenges',
        1,
        (days) =>
          asOwner(
            `INSERT INTO passkey_challenges (challenge_hash, expires_at)
             VALUES (sha256('x'), now() - make_interval(days => $1))`,
            [days],
          ),
      ],
      [
        'due_reminders_sent',
        30,
        (days) =>
          asOwner(
            `INSERT INTO due_reminders_sent (user_id, workspace_id, local_date)
             VALUES ($1, $2, current_date - $3::int)`,
            [ana.id, ws.id, days],
          ),
      ],
      [
        'transactions',
        90,
        async (days) => {
          const cycle = await makeCycle(ws, {
            start_date: '2026-01-01',
            end_date: '2026-01-31',
            status: 'closed',
          });
          const { id } = await makeTransaction(ws, { cycle, deleted: true });
          await owner.query('BEGIN');
          await owner.query(`SELECT set_config('app.purge', 'on', true)`);
          await owner.query(
            `UPDATE transactions SET deleted_at = now() - make_interval(days => $2) WHERE id = $1`,
            [id, days],
          );
          await owner.query('COMMIT');
        },
      ],
      [
        'audit_log',
        730,
        (days) =>
          asOwner(
            `INSERT INTO audit_log (workspace_id, source, table_name, row_id, action, item, after, at)
             VALUES ($1, 'app', 'goals', gen_random_uuid(), 'INSERT', '{}', '{}',
                     now() - make_interval(days => $2))`,
            [ws.id, days],
          ),
      ],
      ['users', 30, (days) => deleteAccount(ana, days)],
    ];

    it.each(cases)('%s: %i dias', async (table, days, insert) => {
      await insert(days - 1);
      expect(await cleanup(owner)).toEqual(NOTHING);
      expect(await count(table)).toBe(1);

      await resetDb();
      ana = await makeRegisteredUser({ email: 'ana@exemplo.com' });
      ws = { id: ana.workspaceId };
      await insert(days + 1);
      const expected = { ...NOTHING, [table]: 1, ...(table === 'users' && { workspaces: 1 }) };
      expect(await cleanup(owner, { dryRun: true })).toEqual(expected);
      expect(await count(table)).toBe(1);
      expect(await cleanup(owner)).toEqual(expected);
      expect(await count(table)).toBe(0);
    });
  });

  it('não toca no que ainda vale: e-mail na fila, convite aberto e lançamento não excluído', async () => {
    const cycle = await makeCycle(ws, { start_date: '2026-01-01', end_date: '2026-01-31' });
    await makeTransaction(ws, { cycle });
    await asOwner(
      `INSERT INTO email_outbox (to_email, template, created_at)
       VALUES ('x@exemplo.com', 'test', now() - interval '1 year')`,
    );
    await asOwner(
      `INSERT INTO signup_invites (code_hash, created_at, expires_at)
       VALUES ('\\x01', now() - interval '1 year', now() + interval '1 day')`,
    );
    expect(await cleanup(owner)).toEqual(NOTHING);
  });

  it('recorrente excluído há mais de 90 dias fica, e o item não volta ao ciclo', async () => {
    const cycle = await makeCycle(ws, {
      start_date: '2026-01-01',
      end_date: '2026-01-31',
      status: 'open',
    });
    await makeRecurringTemplate(ws, { starts_on_month: '2026-01-01' });
    const apply = () =>
      asAppUser(ana.id, async (tx) => {
        const created = await applyRecurring(tx, { wsId: ws.id, cycleId: cycle.id });
        await tx.query('COMMIT');
        return created;
      });
    await apply();
    await asOwner(`UPDATE transactions SET deleted_at = now() - interval '91 days'`);

    expect(await cleanup(owner)).toEqual(NOTHING);
    await apply();
    expect(await count('transactions')).toBe(1);
    expect(await count('transactions', 'deleted_at IS NULL')).toBe(0);
  });

  it('parcelamento excluído há mais de 90 dias sai junto com as parcelas (BE-178)', async () => {
    const cycle = await makeCycle(ws, { start_date: '2026-01-01', end_date: '2026-01-31' });
    const card = await makeAccount(ws, { name: 'Inter', kind: 'credit_card' });
    const plan = { account_id: card.id, first_reference_month: '2026-01-01' };
    const gone = await makeInstallmentPlan(ws, plan);
    const cancelled = await makeInstallmentPlan(ws, { ...plan, cancelled: true });
    await asOwner(
      `INSERT INTO transactions (workspace_id, cycle_id, type, account_id, description, amount_cents,
                                 occurred_on, installment_plan_id, installment_number, deleted_at)
       SELECT $1, $2, 'expense', $3, 'Notebook', 100, '2026-01-01', $4, n, now() - make_interval(days => d)
         FROM (VALUES (1, 91), (2, 89)) v(n, d)`,
      [ws.id, cycle.id, card.id, gone.id],
    );
    await asOwner(
      `UPDATE installment_plans SET deleted_at = now() - interval '91 days', cancelled_at = now()
        WHERE id = $1`,
      [gone.id],
    );

    // Ainda há uma parcela dentro do prazo, que aponta para o plano.
    expect(await cleanup(owner)).toEqual({ ...NOTHING, transactions: 1 });

    await asOwner(`UPDATE transactions SET deleted_at = now() - interval '91 days'`);
    expect(await cleanup(owner)).toEqual({ ...NOTHING, transactions: 1, installment_plans: 1 });
    expect(await count('installment_plans', 'id = $1', [cancelled.id])).toBe(1);
  });

  it('apaga tudo em lotes', async () => {
    await asOwner(
      `INSERT INTO email_outbox (to_email, template, sent_at)
       SELECT 'x@exemplo.com', 'test', now() - interval '31 days' FROM generate_series(1, $1)`,
      [CLEANUP_BATCH * 2 + 1],
    );
    expect(await cleanup(owner)).toEqual({ ...NOTHING, email_outbox: CLEANUP_BATCH * 2 + 1 });
    expect(await count('email_outbox')).toBe(0);
  });

  describe('conta excluída', () => {
    it('some por completo, com ciclo fechado e todas as tabelas do espaço', async () => {
      const bia = await makeRegisteredUser({ email: 'bia@exemplo.com' });
      await fillWorkspace(ws);
      await fillWorkspace({ id: bia.workspaceId });
      await asOwner(`UPDATE cycles SET status = 'closed', closed_at = now()`);
      await asOwner(
        `INSERT INTO email_outbox (to_email, template) VALUES ('ana@exemplo.com', 'test'),
                                                             ('bia@exemplo.com', 'test')`,
      );

      const { rows } = await asOwner<{ name: string }>(
        `SELECT c.table_name AS name FROM information_schema.columns c
           JOIN information_schema.tables t USING (table_schema, table_name)
          WHERE c.table_schema = 'public' AND c.column_name = 'workspace_id'
            AND t.table_type = 'BASE TABLE'`,
      );
      const tables = rows.map((r) => r.name);
      const sizes = async (id: string) =>
        Object.fromEntries(
          await Promise.all(
            tables.map(async (t) => [t, await count(t, 'workspace_id = $1', [id])] as const),
          ),
        );
      const biasBefore = await sizes(bia.workspaceId);
      expect(
        Object.entries(await sizes(ws.id)).filter(([, n]) => n === 0),
        'tabela nova: ponha uma linha em fillWorkspace e apague-a em purge_workspace()',
      ).toEqual([]);

      await deleteAccount(ana, 31);
      expect(await cleanup(owner)).toEqual({ ...NOTHING, workspaces: 1, users: 1 });

      expect(Object.values(await sizes(ws.id)).every((n) => n === 0)).toBe(true);
      expect(await count('workspaces', 'id = $1', [ws.id])).toBe(0);
      expect(await count('users', `email = 'ana@exemplo.com'`)).toBe(0);
      expect(await count('auth_credentials')).toBe(1);
      expect(await count('email_outbox', `to_email = 'ana@exemplo.com'`)).toBe(0);
      // O espaço da Bia fica como estava.
      expect(await sizes(bia.workspaceId)).toEqual(biasBefore);
      expect(await count('email_outbox')).toBe(1);
    });

    it('no espaço dos outros, o que ela lançou fica sem autor', async () => {
      const bia = await makeRegisteredUser({ email: 'bia@exemplo.com' });
      const shared = { id: bia.workspaceId };
      await addMember(shared, ana, 'owner');
      await asOwner('UPDATE workspaces SET created_by = $1 WHERE id = $2', [ana.id, shared.id]);
      const person = await makePerson(shared, { name: 'Ana' });
      await asOwner('UPDATE people SET linked_user_id = $1 WHERE id = $2', [ana.id, person.id]);
      const account = await makeAccount(shared, { name: 'Conta', kind: 'checking' });
      const cycle = await makeCycle(shared, { start_date: '2026-01-01', end_date: '2026-01-31' });
      const tx = await makeTransaction(shared, { cycle, account_id: account.id });
      await asOwner('UPDATE transactions SET created_by = $1 WHERE id = $2', [ana.id, tx.id]);
      await asOwner(`UPDATE cycles SET status = 'closed', closed_at = now()`);

      await deleteAccount(ana, 31);
      expect(await cleanup(owner)).toEqual({ ...NOTHING, workspaces: 1, users: 1 });

      const { rows } = await asOwner(
        `SELECT w.created_by AS workspace, t.created_by AS transaction, p.linked_user_id AS person,
                (SELECT count(*)::int FROM workspace_members m WHERE m.workspace_id = w.id) AS members
           FROM workspaces w JOIN transactions t ON t.workspace_id = w.id
           JOIN people p ON p.workspace_id = w.id AND p.name = 'Ana'
          WHERE w.id = $1`,
        [shared.id],
      );
      expect(rows).toEqual([{ workspace: null, transaction: null, person: null, members: 1 }]);
    });

    it('espaço dividido por duas contas excluídas espera o prazo da última', async () => {
      const bia = await makeRegisteredUser({ email: 'bia@exemplo.com' });
      await addMember(ws, bia, 'editor');
      await deleteAccount(ana, 31);
      await deleteAccount(bia, 10);
      expect(await cleanup(owner)).toEqual({ ...NOTHING, users: 1 });
      expect(await count('workspaces', 'id = $1', [ws.id])).toBe(1);

      await deleteAccount(bia, 31);
      expect(await cleanup(owner)).toEqual({ ...NOTHING, workspaces: 2, users: 1 });
      expect(await count('workspaces')).toBe(0);
    });

    it('nenhuma chave para users impede apagar a conta', async () => {
      const { rows } = await asOwner(
        `SELECT conname FROM pg_constraint
          WHERE contype = 'f' AND confrelid = 'users'::regclass AND confdeltype NOT IN ('c', 'n')`,
      );
      expect(rows, 'chave nova para users: escolha ON DELETE CASCADE ou SET NULL').toEqual([]);
    });
  });

  describe('app_user não passa pela guarda', () => {
    /** Roda como a Ana, dona do espaço, com a chave de limpeza ligada. */
    const withPurgeKey = (sql: string, params: unknown[]) =>
      asAppUser(ana.id, async (tx) => {
        await tx.query(`SELECT set_config('app.purge', 'on', true)`);
        return tx.query(sql, params);
      });

    it('nem no lançamento, nem na cascata que roda como dona da tabela', async () => {
      const cycle = await makeCycle(ws, { start_date: '2026-01-01', end_date: '2026-01-31' });
      const goal = await makeGoal(ws, { name: 'Viagem' });
      await makeGoalPlan(ws, goal, cycle, 100);
      const tx = await makeTransaction(ws, { cycle });
      await asOwner(`UPDATE cycles SET status = 'closed', closed_at = now()`);

      for (const [table, id] of [
        ['transactions', tx.id],
        ['goals', goal.id],
      ] as const) {
        await expect(withPurgeKey(`DELETE FROM ${table} WHERE id = $1`, [id])).rejects.toThrow(
          'CYCLE_CLOSED',
        );
      }
    });

    it('nem consegue chamar purge_workspace', async () => {
      await expect(withPurgeKey('SELECT purge_workspace($1)', [ws.id])).rejects.toThrow(
        /permission denied/,
      );
    });
  });
});
