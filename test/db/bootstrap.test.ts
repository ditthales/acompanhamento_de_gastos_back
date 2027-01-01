import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { asAppUser, asOwner, resetDb } from '../helpers/db.js';
import { workerDb } from '../helpers/worker-db.js';

interface Bootstrapped {
  user_id: string;
  workspace_id: string;
}

/** Conexão como app_user em autocommit (sem app.user_id), como a rota de cadastro vai usar. */
let appUser: pg.Client;

beforeAll(async () => {
  appUser = new pg.Client({ connectionString: workerDb('databaseUrl') });
  await appUser.connect();
});

afterAll(async () => {
  await appUser.end();
});

async function bootstrap(email: string, name = 'Ana', hash = 'hash'): Promise<Bootstrapped> {
  const { rows } = await appUser.query<Bootstrapped>('SELECT * FROM bootstrap_user($1, $2, $3)', [
    email,
    name,
    hash,
  ]);
  return rows[0]!;
}

/** Quantidade de linhas, como app_owner (sem RLS), de cada tabela tocada pelo bootstrap. */
async function counts(): Promise<Record<string, number>> {
  const { rows } = await asOwner<Record<string, number>>(
    `SELECT (SELECT count(*)::int FROM users)             AS users,
            (SELECT count(*)::int FROM auth_credentials)  AS auth_credentials,
            (SELECT count(*)::int FROM workspaces)        AS workspaces,
            (SELECT count(*)::int FROM workspace_members) AS workspace_members,
            (SELECT count(*)::int FROM people)            AS people,
            (SELECT count(*)::int FROM categories)        AS categories`,
  );
  return rows[0]!;
}

describe('bootstrap_user (BE-003)', () => {
  beforeEach(async () => {
    await resetDb();
  });

  it('como app_user, devolve user_id e workspace_id', async () => {
    const result = await bootstrap('a@b.com');
    expect(result.user_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(result.workspace_id).toMatch(/^[0-9a-f-]{36}$/);

    const user = await asOwner<{ email: string; display_name: string; password_hash: string }>(
      `SELECT u.email, u.display_name, c.password_hash
         FROM users u JOIN auth_credentials c ON c.user_id = u.id WHERE u.id = $1`,
      [result.user_id],
    );
    expect(user.rows).toEqual([{ email: 'a@b.com', display_name: 'Ana', password_hash: 'hash' }]);
  });

  it('cria 1 workspace, 1 membro owner, 1 pessoa is_self e 14 categorias', async () => {
    const { user_id: userId, workspace_id: workspaceId } = await bootstrap('a@b.com');

    expect(await counts()).toEqual({
      users: 1,
      auth_credentials: 1,
      workspaces: 1,
      workspace_members: 1,
      people: 1,
      categories: 14,
    });

    const ws = await asOwner(`SELECT name, created_by FROM workspaces WHERE id = $1`, [
      workspaceId,
    ]);
    expect(ws.rows).toEqual([{ name: 'Minhas finanças', created_by: userId }]);

    const member = await asOwner(`SELECT workspace_id, user_id, role FROM workspace_members`);
    expect(member.rows).toEqual([{ workspace_id: workspaceId, user_id: userId, role: 'owner' }]);

    const person = await asOwner(`SELECT workspace_id, name, is_self FROM people`);
    expect(person.rows).toEqual([{ workspace_id: workspaceId, name: 'Ana', is_self: true }]);

    const categories = await asOwner<{ code: string; scope: string; sort_order: number }>(
      `SELECT code, scope, sort_order FROM categories WHERE workspace_id = $1 ORDER BY sort_order`,
      [workspaceId],
    );
    expect(categories.rows.map((c) => c.code)).toEqual([
      'A',
      'H',
      'S',
      'P',
      'L',
      'T',
      'CF',
      'AM',
      'I',
      'D',
      'CA',
      'OO',
      'SAL',
      'RE',
    ]);
    expect(categories.rows.filter((c) => c.scope === 'expense')).toHaveLength(12);
    expect(categories.rows.filter((c) => c.scope === 'income')).toHaveLength(2);
    expect(categories.rows.map((c) => c.sort_order)).toEqual(
      Array.from({ length: 14 }, (_, i) => i + 1),
    );
  });

  it('com app.user_id do novo usuário, o RLS mostra o workspace e as categorias', async () => {
    const { user_id: userId, workspace_id: workspaceId } = await bootstrap('a@b.com');
    // Outro usuário, para garantir que o RLS filtra e não apenas "tudo aparece".
    await bootstrap('outro@b.com', 'Bruno');

    await asAppUser(userId, async (client) => {
      const ws = await client.query<{ id: string }>(`SELECT id FROM workspaces`);
      expect(ws.rows.map((w) => w.id)).toEqual([workspaceId]);

      const categories = await client.query<{ workspace_id: string }>(
        `SELECT workspace_id FROM categories`,
      );
      expect(categories.rowCount).toBe(14);
      expect(new Set(categories.rows.map((c) => c.workspace_id))).toEqual(new Set([workspaceId]));

      const people = await client.query(`SELECT name, is_self FROM people`);
      expect(people.rows).toEqual([{ name: 'Ana', is_self: true }]);
    });
  });

  it('e-mail repetido em maiúsculas falha com 23505 em users_email_key e não grava nada', async () => {
    await bootstrap('a@b.com');
    const before = await counts();

    const error = await bootstrap('A@B.COM', 'Outra Ana').then(
      () => undefined,
      (e: unknown) => e as { code?: string; constraint?: string },
    );
    expect(error, 'o bootstrap deveria falhar').toBeDefined();
    expect(error?.code).toBe('23505');
    expect(error?.constraint).toBe('users_email_key');

    expect(await counts()).toEqual(before);
  });

  describe('permissões', () => {
    const outsider = 'bootstrap_outsider';
    let admin: pg.Client;

    beforeAll(async () => {
      admin = new pg.Client({ connectionString: workerDb('adminDatabaseUrl') });
      await admin.connect();
      // Papel comum (só PUBLIC): pode usar o schema, mas não recebeu EXECUTE na função.
      await admin.query(`DROP ROLE IF EXISTS ${outsider}`);
      await admin.query(`CREATE ROLE ${outsider} LOGIN PASSWORD 'outsider'`);
      await admin.query(`GRANT USAGE ON SCHEMA public TO ${outsider}`);
    });

    afterAll(async () => {
      await admin.query(`REVOKE USAGE ON SCHEMA public FROM ${outsider}`);
      await admin.query(`DROP ROLE ${outsider}`);
      await admin.end();
    });

    it('um papel que não é app_user nem app_owner não executa a função', async () => {
      const url = new URL(workerDb('databaseUrl'));
      url.username = outsider;
      url.password = 'outsider';
      const client = new pg.Client({ connectionString: url.toString() });
      await client.connect();
      try {
        const error = await client
          .query(`SELECT * FROM bootstrap_user('x@y.com', 'X', 'hash')`)
          .then(
            () => undefined,
            (e: unknown) => e as { code?: string; message?: string },
          );
        expect(error, 'a chamada deveria ser negada').toBeDefined();
        expect(error?.code).toBe('42501');
        expect(error?.message).toContain('function bootstrap_user');
      } finally {
        await client.end();
      }
      expect((await counts()).users).toBe(0);
    });

    it('a função é SECURITY DEFINER, de app_owner, com search_path fixo', async () => {
      const { rows } = await asOwner<{ owner: string; secdef: boolean; config: string[] }>(
        `SELECT pg_get_userbyid(p.proowner) AS owner, p.prosecdef AS secdef, p.proconfig AS config
           FROM pg_proc p WHERE p.proname = 'bootstrap_user'`,
      );
      expect(rows).toEqual([{ owner: 'app_owner', secdef: true, config: ['search_path=public'] }]);
    });

    it('app_user lê e escreve nas tabelas de autenticação, que não têm RLS', async () => {
      const { rows } = await asOwner<{ table: string; grants: boolean; rls: boolean }>(
        `SELECT c.relname AS table,
                has_table_privilege('app_user', c.oid, 'SELECT, INSERT, UPDATE, DELETE') AS grants,
                c.relrowsecurity AS rls
           FROM pg_class c
          WHERE c.relname IN ('auth_credentials', 'refresh_tokens', 'signup_invites', 'user_tokens') ORDER BY 1`,
      );
      expect(rows).toEqual([
        { table: 'auth_credentials', grants: true, rls: false },
        { table: 'refresh_tokens', grants: true, rls: false },
        { table: 'signup_invites', grants: true, rls: false },
        { table: 'user_tokens', grants: true, rls: false },
      ]);
    });
  });
});
