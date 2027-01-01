import { beforeEach, describe, expect, it } from 'vitest';
import { asAppUser, asOwner, resetDb } from '../helpers/db.js';
import { addMember, makeUser, makeWorkspace } from '../helpers/factories.js';
import { fillWorkspace } from '../helpers/fill-workspace.js';

/** Tabelas protegidas por RLS e a coluna que diz de que espaço é a linha. */
async function protectedTables(): Promise<{ name: string; column: string }[]> {
  const { rows } = await asOwner<{ name: string; column: string }>(
    `SELECT c.relname AS name,
            CASE WHEN c.relname = 'workspaces' THEN 'id' ELSE 'workspace_id' END AS column
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relrowsecurity
      ORDER BY 1`,
  );
  return rows;
}

/** O histórico (test/db/audit.test.ts) e os convites (test/modules/invitations/invitations.test.ts) só o owner lê. */
const openToViewer = async () =>
  (await protectedTables()).filter(
    ({ name }) => !['audit_log', 'workspace_invitations'].includes(name),
  );

describe('isolamento em todas as tabelas com RLS (BE-160)', () => {
  let ws: { id: string };
  let owner: { id: string };

  beforeEach(async () => {
    await resetDb();
    owner = await makeUser();
    ws = await makeWorkspace(owner);
    await fillWorkspace(ws);
  });

  const visible = (user: { id: string } | null, table: { name: string; column: string }) =>
    asAppUser(user?.id ?? null, async (client) => {
      const { rows } = await client.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ${table.name} WHERE ${table.column} = $1`,
        [ws.id],
      );
      return rows[0]!.n;
    });

  it('membro lê; quem não é membro e quem não tem usuário não veem nada', async () => {
    const outsider = await makeUser();
    await makeWorkspace(outsider, 'Outro');
    const tables = await protectedTables();
    expect(tables.length).toBeGreaterThan(20);
    for (const table of tables) {
      expect(await visible(owner, table), table.name).toBeGreaterThan(0);
      expect(await visible(outsider, table), table.name).toBe(0);
      expect(await visible(null, table), table.name).toBe(0);
    }
  });

  it('viewer lê tudo e não altera nem apaga nada', async () => {
    const viewer = await makeUser();
    await addMember(ws, viewer, 'viewer');
    for (const table of await openToViewer()) {
      expect(await visible(viewer, table), table.name).toBeGreaterThan(0);
      await asAppUser(viewer.id, async (client) => {
        const updated = await client.query(
          `UPDATE ${table.name} SET ${table.column} = ${table.column}`,
        );
        expect(updated.rowCount, `UPDATE ${table.name}`).toBe(0);
        const deleted = await client.query(`DELETE FROM ${table.name}`);
        expect(deleted.rowCount, `DELETE ${table.name}`).toBe(0);
      });
    }
  });

  it('editor não altera os membros nem o espaço', async () => {
    const editor = await makeUser();
    await addMember(ws, editor, 'editor');
    await asAppUser(editor.id, async (client) => {
      expect((await client.query(`UPDATE accounts SET name = name`)).rowCount).toBeGreaterThan(0);
      expect((await client.query(`UPDATE workspace_members SET role = role`)).rowCount).toBe(0);
      expect((await client.query(`UPDATE workspaces SET name = name`)).rowCount).toBe(0);
    });
  });

  it('toda política é avaliada uma vez por consulta, e não por linha', async () => {
    const { rows } = await asOwner<{ policy: string; qual: string; with_check: string | null }>(
      `SELECT tablename || '.' || policyname AS policy, qual, with_check
         FROM pg_policies WHERE schemaname = 'public'`,
    );
    const oncePerQuery = /^\((workspace_)?id = ANY \(\( SELECT my_workspaces\('\w+'/;
    for (const { policy, qual, with_check } of rows) {
      expect(qual, policy).toMatch(oncePerQuery);
      if (with_check !== null) expect(with_check, policy).toMatch(oncePerQuery);
    }
  });
});
