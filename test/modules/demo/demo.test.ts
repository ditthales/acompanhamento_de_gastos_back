import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import {
  changeDemoPassword,
  createDemo,
  removeDemo,
  resetDemo,
} from '../../../src/modules/demo/account.js';
import { fill } from '../../../src/modules/demo/fill.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwner, resetDb } from '../../helpers/db.js';
import { addMember, makeRegisteredUser, makeUser } from '../../helpers/factories.js';
import { fillWorkspace } from '../../helpers/fill-workspace.js';
import { workerDb } from '../../helpers/worker-db.js';

interface Cycle {
  id: string;
  status: string;
  start_date: string;
  end_date: string;
}
interface Summary {
  cycle_id: string;
  projected_balance_cents: number;
  pending_count: number;
  deferred_income_cents: number;
}
type Items<T = object> = { items: T[] };

/** Conexão de `app_owner`, como a do comando. */
let db: pg.Client;
beforeAll(async () => {
  db = new pg.Client({ connectionString: workerDb('migrationDatabaseUrl') });
  await db.connect();
});
afterAll(async () => {
  await db.end();
});

describe('conta de demonstração (BE-192)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });
  afterEach(async () => {
    await app.close();
  });

  const demo = async () =>
    (
      await asOwner<{ id: string; ws: string }>(
        `SELECT u.id, m.workspace_id AS ws FROM users u JOIN workspace_members m ON m.user_id = u.id
          WHERE u.is_demo`,
      )
    ).rows[0]!;

  const send = async (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, body?: object) => {
    const user = await demo();
    const res = await app.inject({
      method,
      url: `/v1/workspaces/${user.ws}${path}`,
      headers: await login(user),
      ...(body && { payload: body }),
    });
    expect(res.statusCode, `${method} ${path}: ${res.body}`).toBeLessThan(300);
    return res;
  };
  const get = async <T>(path: string) => (await send('GET', path)).json<T>();

  /** Do mais antigo ao mais novo. */
  const cycles = async () => (await get<Items<Cycle>>('/cycles')).items.reverse();
  const summaries = async () => {
    const result: (Omit<Summary, 'cycle_id'> & { cycle_id: undefined })[] = [];
    for (const { id } of await cycles()) {
      // O id do ciclo muda a cada vez; os números, não.
      result.push({ ...(await get<Summary>(`/cycles/${id}/summary`)), cycle_id: undefined });
    }
    return result;
  };

  const signIn = (email: string, password: string) =>
    app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email, password } });

  /** Resumo de tudo o que não é da conta de demonstração, em todas as tabelas. */
  const everyoneElse = async () => {
    const user = await demo();
    const { rows: tables } = await asOwner<{ name: string; col: string }>(
      `SELECT DISTINCT ON (c.table_name) c.table_name AS name, c.column_name AS col
         FROM information_schema.columns c JOIN information_schema.tables t USING (table_schema, table_name)
        WHERE table_schema = 'public' AND t.table_type = 'BASE TABLE'
          AND (c.column_name IN ('workspace_id', 'user_id') OR c.table_name IN ('users', 'workspaces') AND c.column_name = 'id')
        ORDER BY c.table_name, c.column_name = 'workspace_id' DESC`,
    );
    const result: Record<string, unknown> = {};
    for (const { name, col } of tables) {
      const { rows } = await asOwner(
        `SELECT count(*)::int AS n, md5(string_agg(t::text, ',' ORDER BY t::text)) AS hash
           FROM ${name} t WHERE ${col} NOT IN ($1, $2)`,
        [user?.id ?? null, user?.ws ?? null].map(
          (v) => v ?? '00000000-0000-0000-0000-000000000000',
        ),
      );
      result[name] = rows[0];
    }
    return result;
  };

  it('create: entra com a senha mostrada, e a segunda vez não muda nada', async () => {
    const access = await createDemo(db);
    expect(access?.password).toMatch(/^[a-z2-9]{5}(-[a-z2-9]{5}){3}$/);
    const res = await signIn(access!.email, access!.password);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ user: { display_name: 'Marina' } });
    const { rows } = await asOwner('SELECT email_verified_at FROM users WHERE is_demo');
    expect(rows[0]!.email_verified_at).not.toBeNull();

    const before = await summaries();
    expect(await createDemo(db)).toBeUndefined();
    expect(await summaries()).toEqual(before);
    expect((await asOwner('SELECT 1 FROM email_outbox')).rowCount).toBe(0);
  });

  it('o banco só aceita uma conta de demonstração', async () => {
    await createDemo(db);
    const ana = await makeUser();
    await expect(
      asOwner('UPDATE users SET is_demo = true WHERE id = $1', [ana.id]),
    ).rejects.toThrow('users_one_demo');
  });

  it('nenhuma tela principal fica vazia', async () => {
    await createDemo(db);
    const all = await cycles();
    expect(all.map((c) => c.status)).toEqual([
      ...Array<string>(3).fill('closed'),
      'open',
      ...Array<string>(5).fill('planned'),
    ]);
    const now = all[3]!;
    const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' });
    expect(now.start_date <= today && today <= now.end_date).toBe(true);

    for (const path of [
      '/people',
      '/accounts',
      '/split-rules',
      '/recurring-templates',
      '/installment-plans',
      '/installment-plans?type=income',
      '/goals',
      '/prepaid-cards',
      '/budgets',
      '/settlements',
      `/cycles/${now.id}/budgets`,
      `/cycles/${now.id}/statements`,
      `/cycles/${now.id}/category-totals`,
      `/transactions?cycle_id=${now.id}`,
    ]) {
      expect((await get<Items>(path)).items.length, path).toBeGreaterThan(0);
    }
    const compare = await get<{ cycles: object[]; categories: object[] }>('/reports/cycles?last=4');
    expect(compare.cycles).toHaveLength(4);
    expect(compare.categories.length).toBeGreaterThan(5);

    const budgets = await get<Items<{ code: string; status: string; is_closed: boolean }>>(
      `/cycles/${now.id}/budgets`,
    );
    expect(Object.fromEntries(budgets.items.map((b) => [b.code, [b.status, b.is_closed]]))).toEqual(
      {
        AM: ['near', false],
        CF: ['over', false],
        T: ['ok', false],
        L: ['ok', true],
      },
    );
  });

  it('os mesmos números em qualquer dia do ano, com saldo positivo do atual em diante', async () => {
    await createDemo(db, { today: '2027-01-01' });
    const first = await summaries();
    for (const s of first.slice(3)) expect(s.projected_balance_cents).toBeGreaterThan(0);
    for (const s of first.slice(0, 3)) expect(s.pending_count).toBe(0);
    expect(first[3]!.deferred_income_cents).toBeGreaterThan(0);

    for (const today of ['2027-02-28', '2027-03-14', '2027-03-31', '2027-08-31', '2028-02-29']) {
      await resetDemo(db, { today });
      expect(await summaries(), today).toEqual(first);
    }
  }, 60_000);

  it('reset desfaz o estrago de um visitante e mantém o espaço, a senha e a sessão', async () => {
    const access = (await createDemo(db))!;
    const { ws } = await demo();
    const session = await signIn(access.email, access.password);
    const before = await summaries();

    const all = await cycles();
    const [category] = (await get<Items<{ id: string }>>('/categories')).items;
    await send('DELETE', `/categories/${category!.id}`);
    await send('DELETE', `/cycles/${all.at(-1)!.id}`);
    await send('POST', `/cycles/${all[3]!.id}/close`);
    await send('PATCH', '', { name: 'Estragado' });

    await resetDemo(db);

    expect((await demo()).ws).toBe(ws);
    expect(await summaries()).toEqual(before);
    expect(await get('')).toMatchObject({ name: 'Minhas finanças' });
    expect((await get<Items>('/categories')).items).toHaveLength(14);
    expect((await signIn(access.email, access.password)).statusCode).toBe(200);
    const refresh = await app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      headers: { 'x-requested-with': 'fetch' },
      cookies: { refresh_token: session.cookies[0]!.value },
    });
    expect(refresh.statusCode).toBe(200);
  });

  it('reset e remove não tocam em mais ninguém', async () => {
    // A mais completa possível: os mesmos dados da demonstração, e uma linha em cada tabela.
    const ana = await makeRegisteredUser();
    await db.query('BEGIN');
    await db.query(`SELECT set_config('app.user_id', $1, true)`, [ana.id]);
    await fill(db, ana.workspaceId, '2026-12-26');
    await db.query('COMMIT');
    await fillWorkspace({ id: (await makeRegisteredUser()).workspaceId });
    const alone = await everyoneElse();

    await createDemo(db);
    const before = await everyoneElse();
    expect(before).toEqual(alone);
    await resetDemo(db);
    expect(await everyoneElse()).toEqual(before);
    await removeDemo(db);
    expect(await everyoneElse()).toEqual(before);
    expect((await asOwner('SELECT 1 FROM users WHERE is_demo')).rowCount).toBe(0);
    expect((await asOwner('SELECT 1 FROM workspaces')).rowCount).toBe(2);
  });

  it('outro membro no espaço: reset e remove recusam, sem apagar nada', async () => {
    await createDemo(db);
    const before = await summaries();
    await addMember({ id: (await demo()).ws }, await makeUser(), 'viewer');

    await expect(resetDemo(db)).rejects.toThrow('nada foi apagado');
    await expect(removeDemo(db)).rejects.toThrow('nada foi apagado');
    expect(await summaries()).toEqual(before);
  });

  it('sem conta de demonstração, os comandos recusam', async () => {
    await makeRegisteredUser();
    for (const command of [resetDemo, removeDemo, changeDemoPassword]) {
      await expect(command(db)).rejects.toThrow('não há conta de demonstração');
    }
    expect((await asOwner('SELECT 1 FROM workspaces')).rowCount).toBe(1);
  });

  it('falha no meio: os dados de antes continuam inteiros', async () => {
    await createDemo(db);
    const ids = async () => (await cycles()).map((c) => c.id);
    const [before, idsBefore] = [await summaries(), await ids()];
    // Os acertos são dos últimos a ser gravados.
    await asOwner(
      'ALTER TABLE settlements ADD CONSTRAINT falha CHECK (amount_cents = 0) NOT VALID',
    );
    try {
      await expect(resetDemo(db)).rejects.toThrow('falha');
    } finally {
      await asOwner('ALTER TABLE settlements DROP CONSTRAINT falha');
    }
    expect(await summaries()).toEqual(before);
    expect(await ids()).toEqual(idsBefore);
  });

  it('trava cruzada com um visitante: tenta de novo, até 3 vezes', async () => {
    await createDemo(db);
    const failing = (times: number) => {
      let calls = 0;
      const query = (sql: string, params?: unknown[]) => {
        if (sql.includes('purge_workspace') && calls++ < times) {
          return Promise.reject(Object.assign(new Error('deadlock'), { code: '40P01' }));
        }
        return db.query(sql, params);
      };
      return { query } as unknown as pg.Client;
    };
    await resetDemo(failing(2));
    await expect(resetDemo(failing(3))).rejects.toThrow('deadlock');
    expect(await cycles()).toHaveLength(9);
  });

  it('password: a senha antiga para de valer e as sessões caem', async () => {
    const old = (await createDemo(db))!;
    await signIn(old.email, old.password);
    const access = await changeDemoPassword(db);

    expect(access.password).not.toBe(old.password);
    expect((await signIn(old.email, old.password)).statusCode).toBe(401);
    expect((await asOwner('SELECT 1 FROM refresh_tokens WHERE revoked_at IS NULL')).rowCount).toBe(
      0,
    );
    expect((await signIn(access.email, access.password)).statusCode).toBe(200);
  });

  it('app_user não executa create_workspace', async () => {
    const { rows } = await asOwner<{ ok: boolean }>(
      `SELECT has_function_privilege('app_user', 'create_workspace(uuid, text, uuid)', 'EXECUTE') AS ok`,
    );
    expect(rows[0]!.ok).toBe(false);
  });
});
