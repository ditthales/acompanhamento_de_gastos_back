import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { closePool, getPool, initPool } from '../../src/db/pool.js';
import { withAnonTx, withUserTx, type Tx } from '../../src/db/tx.js';
import { ApiError } from '../../src/lib/errors.js';
import { testConfig } from '../helpers/app.js';
import { asOwner, resetDb } from '../helpers/db.js';

interface Tenant {
  userId: string;
  workspaceId: string;
}

/** Usuário com workspace próprio (membro owner) e uma pessoa com o nome dele. */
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
  await asOwner(`INSERT INTO people (workspace_id, name, is_self) VALUES ($1, $2, true)`, [
    workspaceId,
    name,
  ]);
  return { userId, workspaceId };
}

async function peopleWorkspaces(tx: Tx): Promise<string[]> {
  const { rows } = await tx.query<{ workspace_id: string }>(
    `SELECT DISTINCT workspace_id FROM people`,
  );
  return rows.map((r) => r.workspace_id);
}

/** Captura o erro de uma promessa (falha o teste se ela resolver). */
async function rejection(promise: Promise<unknown>): Promise<unknown> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error, 'deveria ter falhado').toBeDefined();
  return error;
}

let a: Tenant;
let b: Tenant;

beforeEach(async () => {
  await resetDb();
  a = await makeTenant('ana');
  b = await makeTenant('bruno');
});

describe('withUserTx (pool com várias conexões)', () => {
  beforeAll(() => {
    initPool(testConfig({ DB_POOL_SIZE: '5' }));
  });
  afterAll(async () => {
    await closePool();
  });

  it('A lê os próprios dados e B não lê os de A', async () => {
    expect(await withUserTx(a.userId, peopleWorkspaces)).toEqual([a.workspaceId]);
    expect(await withUserTx(b.userId, peopleWorkspaces)).toEqual([b.workspaceId]);
  });

  it('erro no meio de dois INSERT desfaz os dois', async () => {
    const before = await asOwner<{ n: number }>(`SELECT count(*)::int AS n FROM categories`);
    const boom = new Error('boom');
    const error = await rejection(
      withUserTx(a.userId, async (tx) => {
        await tx.query(`INSERT INTO categories (workspace_id, name) VALUES ($1, 'Um')`, [
          a.workspaceId,
        ]);
        await tx.query(`INSERT INTO categories (workspace_id, name) VALUES ($1, 'Dois')`, [
          a.workspaceId,
        ]);
        throw boom;
      }),
    );
    expect(error).toBe(boom);
    const after = await asOwner<{ n: number }>(`SELECT count(*)::int AS n FROM categories`);
    expect(after.rows[0]!.n).toBe(before.rows[0]!.n);
  });

  it('20 chamadas simultâneas alternando A e B só veem o próprio workspace', async () => {
    const calls = Array.from({ length: 20 }, (_, i) => (i % 2 === 0 ? a : b));
    const results = await Promise.all(
      calls.map((tenant) =>
        withUserTx(tenant.userId, async (tx) => {
          // Segura a conexão um pouco para as transações se sobreporem de verdade.
          await tx.query(`SELECT pg_sleep(0.05)`);
          return peopleWorkspaces(tx);
        }),
      ),
    );
    results.forEach((workspaces, i) => {
      expect(workspaces).toEqual([calls[i]!.workspaceId]);
    });
  });

  it('consulta acima de 5s vira 503 TIMEOUT', async () => {
    const error = await rejection(withUserTx(a.userId, (tx) => tx.query(`SELECT pg_sleep(6)`)));
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 503, code: 'TIMEOUT' });
  }, 15_000);

  it('usuário excluído é recusado com 401 UNAUTHENTICATED', async () => {
    await asOwner(`UPDATE users SET deleted_at = now() WHERE id = $1`, [a.userId]);
    const error = await rejection(withUserTx(a.userId, peopleWorkspaces));
    expect(error).toMatchObject({ status: 401, code: 'UNAUTHENTICATED' });
  });

  it('usuário inexistente ou id que não é UUID é recusado com 401 UNAUTHENTICATED', async () => {
    for (const id of ['00000000-0000-0000-0000-000000000000', 'nao-e-uuid', '']) {
      const error = await rejection(withUserTx(id, peopleWorkspaces));
      expect(error, id).toMatchObject({ status: 401, code: 'UNAUTHENTICATED' });
    }
  });

  it('bigint chega como number e date como string YYYY-MM-DD', async () => {
    const row = await withUserTx(a.userId, async (tx) => {
      const { rows } = await tx.query<{ n: unknown; d: unknown }>(
        `SELECT 12345678901::bigint AS n, '2026-12-15'::date AS d`,
      );
      return rows[0]!;
    });
    expect(row).toEqual({ n: 12345678901, d: '2026-12-15' });
  });

  it('withAnonTx lê tabelas sem RLS e não enxerga as com RLS', async () => {
    const result = await withAnonTx(async (tx) => {
      const users = await tx.query(`SELECT id FROM users`);
      const people = await tx.query(`SELECT id FROM people`);
      return { users: users.rowCount, people: people.rowCount };
    });
    expect(result).toEqual({ users: 2, people: 0 });
  });
});

describe('sem vazamento entre requisições (pool com uma conexão)', () => {
  beforeAll(() => {
    initPool(testConfig({ DB_POOL_SIZE: '1' }));
  });
  afterAll(async () => {
    await closePool();
  });
  afterEach(async () => {
    // Próximo teste começa com uma conexão nova.
    await closePool();
    initPool(testConfig({ DB_POOL_SIZE: '1' }));
  });

  it('consulta direta no pool, numa conexão nova, não lê nada', async () => {
    const { rows } = await getPool().query(`SELECT id FROM people`);
    expect(rows).toEqual([]);
  });

  it('depois de uma transação de A, a mesma conexão sem set_config não tem usuário', async () => {
    const pidA = await withUserTx(a.userId, async (tx) => {
      const { rows } = await tx.query<{ pid: number }>(`SELECT pg_backend_pid() AS pid`);
      return rows[0]!.pid;
    });

    const client = await getPool().connect();
    try {
      const { rows } = await client.query<{ pid: number; user_id: string | null }>(
        `SELECT pg_backend_pid() AS pid, current_setting('app.user_id', true) AS user_id`,
      );
      expect(rows[0]!.pid).toBe(pidA); // é mesmo a conexão reaproveitada
      // O PostgreSQL deixa '' (e não NULL) depois do SET LOCAL; os dois significam "sem usuário".
      expect([null, '']).toContain(rows[0]!.user_id);

      // Com current_app_user() tratando '' como NULL (migração 006), o RLS devolve zero linhas
      // em vez de falhar com 22P02.
      const people = await client.query(`SELECT id FROM people`);
      expect(people.rows).toEqual([]);
      const views = await client.query(`SELECT * FROM cycle_summary`);
      expect(views.rows).toEqual([]);
    } finally {
      client.release();
    }
  });

  it('depois de um erro de A, a conexão volta ao pool sem usuário', async () => {
    await rejection(withUserTx(a.userId, () => Promise.reject(new Error('boom'))));
    const { rows } = await getPool().query(`SELECT id FROM people`);
    expect(rows).toEqual([]);
  });

  it('B na mesma conexão logo depois de A não vê os dados de A', async () => {
    await withUserTx(a.userId, peopleWorkspaces);
    expect(await withUserTx(b.userId, peopleWorkspaces)).toEqual([b.workspaceId]);
  });
});
