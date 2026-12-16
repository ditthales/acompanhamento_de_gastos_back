import { randomUUID } from 'node:crypto';
import { hashPassword } from '../../src/lib/password.js';
import { asOwner } from './db.js';

/**
 * Fábricas de dados para os testes. As próximas issues vão preenchendo:
 *   - makeUser, makeWorkspace, addMember (BE-007)
 *   - makePerson (BE-023 em diante)
 *   - makeAccount, makeCategory (BE-030 em diante)
 *   - makeCycle, makeTransaction (BE-050 em diante)
 * Todas gravam com asOwner() (test/helpers/db.ts) e devolvem a linha criada.
 */
export interface TestUser {
  id: string;
  email: string;
}

export type TestRole = 'owner' | 'editor' | 'viewer';

export interface TestWorkspace {
  id: string;
  name: string;
}

/** Usuário ativo, sem senha (os testes entram com `login(user)`). */
export async function makeUser(overrides: { email?: string; display_name?: string } = {}) {
  const email = overrides.email ?? `user-${randomUUID()}@example.com`;
  const { rows } = await asOwner<TestUser>(
    `INSERT INTO users (email, display_name) VALUES ($1, $2) RETURNING id, email::text`,
    [email, overrides.display_name ?? 'Usuário de teste'],
  );
  return rows[0]!;
}

/** Workspace criado por `owner`, que entra como membro `owner`. */
export async function makeWorkspace(owner: { id: string }, name = 'Casa'): Promise<TestWorkspace> {
  const { rows } = await asOwner<TestWorkspace>(
    `INSERT INTO workspaces (name, created_by) VALUES ($1, $2) RETURNING id, name`,
    [name, owner.id],
  );
  const ws = rows[0]!;
  await addMember(ws, owner, 'owner');
  return ws;
}

/** Põe `user` no workspace com o papel dado. */
export async function addMember(ws: { id: string }, user: { id: string }, role: TestRole) {
  await asOwner(`INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, $3)`, [
    ws.id,
    user.id,
    role,
  ]);
}

/** Senha padrão de `makeRegisteredUser`. */
export const TEST_PASSWORD = 'senha-super-secreta-123';

/**
 * Usuário completo, como o cadastro cria (`bootstrap_user()`: credencial, workspace pessoal,
 * pessoa "eu" e categorias), com senha: serve para testar o login de verdade (BE-012).
 * `passwordHash` permite gravar um hash pronto (por exemplo, com parâmetros antigos).
 */
export async function makeRegisteredUser(
  overrides: { email?: string; password?: string; passwordHash?: string } = {},
): Promise<TestUser & { password: string; workspaceId: string }> {
  const email = overrides.email ?? `user-${randomUUID()}@example.com`;
  const password = overrides.password ?? TEST_PASSWORD;
  const passwordHash = overrides.passwordHash ?? (await hashPassword(password));
  const { rows } = await asOwner<{ user_id: string; workspace_id: string }>(
    'SELECT user_id, workspace_id FROM bootstrap_user($1, $2, $3)',
    [email, 'Usuário de teste', passwordHash],
  );
  return { id: rows[0]!.user_id, email, password, workspaceId: rows[0]!.workspace_id };
}
