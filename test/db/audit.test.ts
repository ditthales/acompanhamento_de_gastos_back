import { beforeEach, describe, expect, it } from 'vitest';
import { withUserTx } from '../../src/db/tx.js';
import { AUDITED_TABLES } from '../../src/modules/audit/schemas.js';
import { replaceShares } from '../../src/modules/split-rules/shares.js';
import { buildTestApp } from '../helpers/app.js';
import { asAppUser, asOwner, resetDb } from '../helpers/db.js';
import {
  addMember,
  makeCycle,
  makePerson,
  makeRegisteredUser,
  makeUser,
} from '../helpers/factories.js';
import { fillWorkspace } from '../helpers/fill-workspace.js';

/** Tabelas do espaço que ficam fora do histórico, de propósito: cadastros e credenciais. */
const NOT_AUDITED = [
  'accounts',
  'agent_grants',
  'audit_log',
  'categories',
  'due_reminders_sent',
  'oauth_codes',
  'people',
  'split_rule_participants',
  'split_rules',
  'workspace_invitations',
];

interface Logged {
  user_id: string | null;
  source: string;
  grant_id: string | null;
  grant_name: string | null;
  request_id: string | null;
  table_name: string;
  row_id: string;
  action: string;
  item: Record<string, unknown>;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
}

const logged = async (where = 'true', params: unknown[] = []) =>
  (await asOwner<Logged>(`SELECT * FROM audit_log WHERE ${where} ORDER BY id`, params)).rows;

describe('gatilho do histórico (BE-170)', () => {
  let ana: Awaited<ReturnType<typeof makeRegisteredUser>>;
  let ws: { id: string };

  beforeEach(async () => {
    await resetDb();
    ana = await makeRegisteredUser();
    ws = { id: ana.workspaceId };
  });

  it('toda tabela com workspace_id tem o gatilho ou está na lista de exceções', async () => {
    const { rows } = await asOwner<{ name: string; type: number | null }>(
      `SELECT c.relname AS name, t.tgtype::int AS type
         FROM pg_attribute a
         JOIN pg_class c ON c.oid = a.attrelid AND c.relkind = 'r'
                        AND c.relnamespace = 'public'::regnamespace
         LEFT JOIN pg_trigger t ON t.tgrelid = c.oid AND t.tgfoid = 'audit_change()'::regprocedure
        WHERE a.attname = 'workspace_id' AND NOT a.attisdropped`,
    );
    expect(
      rows
        .filter((r) => r.type === null)
        .map((r) => r.name)
        .sort(),
      'tabela nova: crie o gatilho com audit_change(), ou ponha em NOT_AUDITED se não é dado financeiro',
    ).toEqual(NOT_AUDITED);
    const audited = rows.filter((r) => r.type !== null);
    expect(audited.map((r) => r.name).sort()).toEqual([...AUDITED_TABLES].sort());
    // AFTER ... FOR EACH ROW, nos três comandos: ROW (1) + INSERT (4) + DELETE (8) + UPDATE (16).
    for (const { name, type } of audited) expect(type, name).toBe(29);
  });

  it('grava a criação em cada tabela, com o que identifica o item', async () => {
    await fillWorkspace(ws);
    await addMember(ws, await makeUser(), 'editor');
    for (const table of AUDITED_TABLES) {
      // Quem cria o espaço entra como dono na mesma hora, e isso não é registrado.
      const where = table === 'workspace_members' ? `AND role <> 'owner'` : '';
      const { rows } = await asOwner<{ n: number }>(
        `SELECT count(*)::int AS n FROM ${table} WHERE workspace_id = $1 ${where}`,
        [ws.id],
      );
      const created = await logged(`table_name = $1 AND action = 'INSERT'`, [table]);
      expect(created.length, table).toBe(rows[0]!.n);
      expect(created.length, table).toBeGreaterThan(0);
      for (const change of created) {
        expect(change, table).toMatchObject({ source: 'system', user_id: null, before: null });
        expect(Object.values(change.item).some(Boolean), table).toBe(true);
        expect(change.after, table).not.toHaveProperty('workspace_id');
      }
    }
    const [share] = await logged(`table_name = 'transaction_shares'`);
    expect(share!.item).toMatchObject({
      description: 'Feira',
      person_id: expect.any(String) as unknown,
    });
    const [movement] = await logged(`table_name = 'goal_movements'`);
    expect(movement!.item).toMatchObject({ name: 'Viagem' });
    const [spend] = await logged(`table_name = 'prepaid_movements' AND item ->> 'kind' = 'spend'`);
    expect(spend!.item).toMatchObject({ name: 'Refeição', description: 'Almoço' });
  });

  describe('com um lançamento', () => {
    let tx: string;
    beforeEach(async () => {
      ({
        market: { id: tx },
      } = await fillWorkspace(ws));
      await asOwner('DELETE FROM audit_log');
    });

    it('UPDATE guarda só o que mudou; sem mudança, não grava', async () => {
      await asOwner('UPDATE transactions SET amount_cents = amount_cents, updated_at = now()');
      expect(await logged()).toEqual([]);

      await asOwner(`UPDATE transactions SET amount_cents = 8490, notes = 'x' WHERE id = $1`, [tx]);
      expect(await logged()).toMatchObject([
        {
          table_name: 'transactions',
          row_id: tx,
          action: 'UPDATE',
          item: { description: 'Feira', type: 'expense' },
          before: { amount_cents: 10_001, notes: null },
          after: { amount_cents: 8490, notes: 'x' },
        },
      ]);
      expect(Object.keys((await logged())[0]!.before!)).toHaveLength(2);
    });

    it('DELETE guarda o que havia, inclusive o que sai em cascata', async () => {
      await asOwner('DELETE FROM transactions WHERE id = $1', [tx]);
      const gone = await logged();
      expect(gone.map((g) => [g.table_name, g.action, g.row_id, g.after])).toEqual(
        expect.arrayContaining([
          ['transactions', 'DELETE', tx, null],
          ['transaction_shares', 'DELETE', tx, null],
        ]),
      );
      expect(gone.find((g) => g.table_name === 'transactions')!.before).toMatchObject({
        description: 'Feira',
        amount_cents: 10_001,
      });
    });

    it('trocar as partes grava só as que mudaram', async () => {
      const app = await buildTestApp();
      try {
        const bia = (await asOwner<{ id: string }>(`SELECT id FROM people WHERE name = 'Bia'`))
          .rows[0]!.id;
        const leo = (await makePerson(ws, { name: 'Leo' })).id;
        const save = (shares: [string, number][]) =>
          withUserTx(ana.id, (t) =>
            replaceShares(
              t,
              ws.id,
              tx,
              10_001,
              null,
              shares.map(([personId, amountCents]) => ({ personId, amountCents })),
            ),
          );
        await save([[bia, 4000]]);
        expect(await logged()).toEqual([]);

        await save([
          [bia, 5000],
          [leo, 100],
        ]);
        await save([[leo, 100]]);
        expect(
          (await logged()).map((c) => [c.action, c.item.person_id, c.before, c.after]),
        ).toMatchObject([
          ['UPDATE', bia, { amount_cents: 4000 }, { amount_cents: 5000 }],
          ['INSERT', leo, null, { amount_cents: 100 }],
          ['DELETE', bia, { amount_cents: 5000 }, null],
        ]);
      } finally {
        await app.close();
      }
    });
  });

  it('origem: app, agente (com o nome da credencial) e nada que vaze para a transação seguinte', async () => {
    const app = await buildTestApp();
    try {
      await fillWorkspace(ws);
      const grant = (await asOwner<{ id: string }>('SELECT id FROM agent_grants')).rows[0]!.id;
      await asOwner('DELETE FROM audit_log');
      const rename = (name: string, origin?: { requestId?: string; grantId?: string }) =>
        withUserTx(
          ana.id,
          (t) => t.query('UPDATE goals SET name = $2 WHERE workspace_id = $1', [ws.id, name]),
          origin ? { origin } : {},
        );
      await rename('A', { requestId: 'r1', grantId: grant });
      await rename('B', { requestId: 'r2' });
      await rename('C');
      const by = { user_id: ana.id };
      expect(await logged()).toMatchObject([
        { ...by, source: 'agent', grant_id: grant, grant_name: 'Agente', request_id: 'r1' },
        { ...by, source: 'app', grant_id: null, grant_name: null, request_id: 'r2' },
        { ...by, source: 'app', grant_id: null, grant_name: null, request_id: null },
      ]);
    } finally {
      await app.close();
    }
  });

  describe('app_user', () => {
    beforeEach(async () => {
      await makeCycle(ws, { start_date: '2026-01-01', end_date: '2026-01-31' });
    });

    it('nem o owner grava, altera ou apaga o histórico', async () => {
      for (const sql of [
        `INSERT INTO audit_log (workspace_id, source, table_name, row_id, action, item, after)
         VALUES ('${ws.id}', 'app', 'cycles', gen_random_uuid(), 'INSERT', '{}', '{}')`,
        `UPDATE audit_log SET source = 'app'`,
        'DELETE FROM audit_log',
        'TRUNCATE audit_log',
      ]) {
        await expect(
          asAppUser(ana.id, (c) => c.query(sql)),
          sql,
        ).rejects.toThrow(/permission denied/);
      }
      expect(await logged()).toHaveLength(1);
    });

    it('não desliga o histórico com a chave da limpeza', async () => {
      await asAppUser(ana.id, async (c) => {
        await c.query(`SELECT set_config('app.purge', 'on', true)`);
        await c.query(`UPDATE cycles SET notes = 'x'`);
        expect((await c.query('SELECT 1 FROM audit_log')).rowCount).toBe(2);
      });
    });

    it('só o owner do espaço lê', async () => {
      const see = (user: { id: string }) =>
        asAppUser(user.id, async (c) => (await c.query('SELECT 1 FROM audit_log')).rowCount);
      const editor = await makeUser();
      await addMember(ws, editor, 'editor');
      // A mudança de antes e a entrada do editor.
      expect(await see(ana)).toBe(2);
      expect(await see(editor)).toBe(0);
      expect(await see(await makeRegisteredUser())).toBe(0);
    });
  });

  it('a limpeza não entra no histórico', async () => {
    await fillWorkspace(ws);
    await asOwner('DELETE FROM audit_log');
    await asOwner(
      `WITH k AS MATERIALIZED (SELECT set_config('app.purge', 'on', true))
       DELETE FROM settlements USING k`,
    );
    expect(await logged()).toEqual([]);
  });
});
