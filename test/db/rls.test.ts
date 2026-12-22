import type pg from 'pg';
import { beforeEach, describe, expect, it } from 'vitest';
import { asAppUser, asOwner, resetDb } from '../helpers/db.js';

interface Tenant {
  userId: string;
  workspaceId: string;
  cycleId: string;
  accountId: string;
  transactionId: string;
}

/** Usuário com workspace (membro owner), um ciclo aberto, uma conta e um lançamento. */
async function makeTenant(name: string): Promise<Tenant> {
  const user = await asOwner<{ id: string }>(
    `INSERT INTO users (email, display_name) VALUES ($1, $2) RETURNING id`,
    [`${name}@example.com`, name],
  );
  const userId = user.rows[0]!.id;
  const ws = await asOwner<{ id: string }>(
    `INSERT INTO workspaces (name, created_by) VALUES ($1, $2) RETURNING id`,
    [`Espaço ${name}`, userId],
  );
  const workspaceId = ws.rows[0]!.id;
  await asOwner(`INSERT INTO workspace_members (workspace_id, user_id) VALUES ($1, $2)`, [
    workspaceId,
    userId,
  ]);
  const cycle = await asOwner<{ id: string }>(
    `INSERT INTO cycles (workspace_id, label, reference_month, start_date, end_date, status)
     VALUES ($1, 'dez-26', '2026-12-01', '2026-12-01', '2026-12-31', 'open') RETURNING id`,
    [workspaceId],
  );
  const cycleId = cycle.rows[0]!.id;
  const account = await asOwner<{ id: string }>(
    `INSERT INTO accounts (workspace_id, name, kind) VALUES ($1, 'Conta', 'checking') RETURNING id`,
    [workspaceId],
  );
  const accountId = account.rows[0]!.id;
  const tx = await asOwner<{ id: string }>(
    `INSERT INTO transactions (workspace_id, cycle_id, type, account_id, description,
                               amount_cents, occurred_on, created_by)
     VALUES ($1, $2, 'expense', $3, 'Aluguel', 150000, '2026-12-05', $4) RETURNING id`,
    [workspaceId, cycleId, accountId, userId],
  );
  return { userId, workspaceId, cycleId, accountId, transactionId: tx.rows[0]!.id };
}

async function count(client: pg.Client, relation: string, workspaceId: string): Promise<number> {
  const { rows } = await client.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM ${relation} WHERE workspace_id = $1`,
    [workspaceId],
  );
  return rows[0]!.n;
}

/** Executa `sql` e devolve o SQLSTATE do erro (ou falha se não houver erro). */
async function sqlState(client: pg.Client, sql: string, params: unknown[]): Promise<unknown> {
  const error = await client.query(sql, params).then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error, 'a consulta deveria falhar').toBeDefined();
  return (error as { code?: string; constraint?: string }).code;
}

describe('RLS e restrições (conectado como app_user)', () => {
  let a: Tenant;
  let b: Tenant;

  beforeEach(async () => {
    await resetDb();
    a = await makeTenant('ana');
    b = await makeTenant('bruno');
  });

  it('app_user não é superusuário nem tem BYPASSRLS', async () => {
    const { rows } = await asOwner<{ rolsuper: boolean; rolbypassrls: boolean }>(
      `SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = 'app_user'`,
    );
    expect(rows).toEqual([{ rolsuper: false, rolbypassrls: false }]);
  });

  it('o usuário enxerga os próprios dados', async () => {
    await asAppUser(a.userId, async (client) => {
      expect(await count(client, 'transactions', a.workspaceId)).toBe(1);
      expect(await count(client, 'cycle_checklist', a.workspaceId)).toBe(1);
      expect(await count(client, 'cycle_summary', a.workspaceId)).toBe(1);
    });
  });

  it('o usuário B não lê nenhuma linha do workspace A', async () => {
    await asAppUser(b.userId, async (client) => {
      for (const relation of [
        'transactions',
        'cycle_checklist',
        'cycle_summary',
        'cycles',
        'accounts',
        'workspace_members',
      ]) {
        expect(await count(client, relation, a.workspaceId), relation).toBe(0);
      }
      const ws = await client.query(`SELECT id FROM workspaces WHERE id = $1`, [a.workspaceId]);
      expect(ws.rowCount).toBe(0);
    });
  });

  it('o que A deve a uma pessoa (payable) só aparece para A', async () => {
    await asOwner(
      `WITH p AS (INSERT INTO people (workspace_id, name) VALUES ($1, 'Mãe') RETURNING id)
       INSERT INTO settlements (workspace_id, person_id, cycle_id, amount_cents, settled_on)
       SELECT $1, p.id, $2, 3000, '2026-12-10' FROM p`,
      [a.workspaceId, a.cycleId],
    );
    const payables = `SELECT pending_cents::int AS cents FROM cycle_checklist
                       WHERE item_kind = 'payable'`;

    await asAppUser(a.userId, async (client) => {
      expect((await client.query(payables)).rows).toEqual([{ cents: 3000 }]);
    });
    await asAppUser(b.userId, async (client) => {
      expect((await client.query(payables)).rows).toEqual([]);
    });
  });

  it('sem app.user_id o app_user não lê nada', async () => {
    await asAppUser(null, async (client) => {
      const { rows } = await client.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM transactions`,
      );
      expect(rows[0]!.n).toBe(0);
    });
  });

  it('inserir categoria no workspace de outro usuário viola a política (42501)', async () => {
    await asAppUser(b.userId, async (client) => {
      const code = await sqlState(
        client,
        `INSERT INTO categories (workspace_id, name) VALUES ($1, 'x')`,
        [a.workspaceId],
      );
      expect(code).toBe('42501');
    });
  });

  it('o usuário insere categoria no próprio workspace', async () => {
    await asAppUser(a.userId, async (client) => {
      const res = await client.query(
        `INSERT INTO categories (workspace_id, name) VALUES ($1, 'Mercado') RETURNING id`,
        [a.workspaceId],
      );
      expect(res.rowCount).toBe(1);
    });
  });

  it('dois ciclos sobrepostos no mesmo workspace falham (EXCLUDE, 23P01)', async () => {
    await asAppUser(a.userId, async (client) => {
      const code = await sqlState(
        client,
        `INSERT INTO cycles (workspace_id, label, reference_month, start_date, end_date)
         VALUES ($1, 'jan-27', '2027-01-01', '2026-12-20', '2027-01-19')`,
        [a.workspaceId],
      );
      expect(code).toBe('23P01');
    });
  });

  it('dois ciclos open no mesmo workspace falham (cycles_one_open_per_ws, 23505)', async () => {
    await asAppUser(a.userId, async (client) => {
      const error = await client
        .query(
          `INSERT INTO cycles (workspace_id, label, reference_month, start_date, end_date, status)
           VALUES ($1, 'jan-27', '2027-01-01', '2027-01-01', '2027-01-31', 'open')`,
          [a.workspaceId],
        )
        .then(
          () => undefined,
          (e: unknown) => e as { code?: string; constraint?: string },
        );
      expect(error?.code).toBe('23505');
      expect(error?.constraint).toBe('cycles_one_open_per_ws');
    });
  });

  it('mês de referência repetido usa a restrição cycles_reference_month_per_ws', async () => {
    const error = await asOwner(
      `INSERT INTO cycles (workspace_id, label, reference_month, start_date, end_date)
       VALUES ($1, 'outro', '2026-12-01', '2027-02-01', '2027-02-28')`,
      [a.workspaceId],
    ).then(
      () => undefined,
      (e: unknown) => e as { code?: string; constraint?: string },
    );
    expect(error?.code).toBe('23505');
    expect(error?.constraint).toBe('cycles_reference_month_per_ws');
  });

  it('set_updated_at atualiza updated_at nas transações', async () => {
    await asOwner(`UPDATE transactions SET updated_at = '2000-01-01' WHERE id = $1`, [
      a.transactionId,
    ]);
    const { rows } = await asOwner<{ recent: boolean }>(
      `SELECT updated_at > now() - interval '1 minute' AS recent FROM transactions WHERE id = $1`,
      [a.transactionId],
    );
    expect(rows[0]!.recent).toBe(true);
  });
});
