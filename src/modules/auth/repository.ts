// Só SQL. Funções pequenas, nomeadas pelo que fazem.
import type { Tx } from '../../db/tx.js';

export interface UserRow {
  id: string;
  email: string;
  display_name: string;
  locale: string;
  timezone: string;
}

/**
 * `bootstrap_user()` (BE-003): cria usuário, credencial, workspace pessoal, membro owner,
 * pessoa "eu" e as 14 categorias padrão. E-mail repetido lança `23505 users_email_key`, que o
 * tradutor de erros transforma em `409 EMAIL_TAKEN`.
 */
export async function bootstrapUser(
  tx: Tx,
  email: string,
  displayName: string,
  passwordHash: string,
): Promise<{ user_id: string; workspace_id: string }> {
  const { rows } = await tx.query<{ user_id: string; workspace_id: string }>(
    'SELECT user_id, workspace_id FROM bootstrap_user($1, $2, $3)',
    [email, displayName, passwordHash],
  );
  return rows[0]!;
}

/** Perfil público do usuário (o mesmo formato de `GET /v1/me`). */
export async function findUserById(tx: Tx, userId: string): Promise<UserRow | undefined> {
  const { rows } = await tx.query<UserRow>(
    `SELECT id, email::text AS email, display_name, locale, timezone
       FROM users WHERE id = $1 AND deleted_at IS NULL`,
    [userId],
  );
  return rows[0];
}

/** Usuário ativo (não excluído) com o hash da senha, pelo e-mail (já normalizado). */
export async function findLoginByEmail(
  tx: Tx,
  email: string,
): Promise<(UserRow & { password_hash: string }) | undefined> {
  const { rows } = await tx.query<UserRow & { password_hash: string }>(
    `SELECT u.id, u.email::text AS email, u.display_name, u.locale, u.timezone, a.password_hash
       FROM users u JOIN auth_credentials a ON a.user_id = u.id
      WHERE u.email = $1 AND u.deleted_at IS NULL`,
    [email],
  );
  return rows[0];
}

/** Troca o hash da senha (rehash no login, troca de senha no BE-016). */
export async function updatePasswordHash(
  tx: Tx,
  userId: string,
  passwordHash: string,
): Promise<void> {
  await tx.query(
    'UPDATE auth_credentials SET password_hash = $1, updated_at = now() WHERE user_id = $2',
    [passwordHash, userId],
  );
}

/**
 * Primeiro workspace (por `created_at`) não arquivado em que o usuário é `owner`, ou `null`.
 *
 * `workspace_members` tem RLS e as rotas de auth rodam em `withAnonTx` (sem `app.user_id`).
 * Por isso a função define `app.user_id` com `set_config(..., true)` (só nesta transação) antes
 * da consulta. **Só chame depois de autenticar o usuário** (senha conferida ou token válido).
 */
export async function getDefaultWorkspaceId(tx: Tx, userId: string): Promise<string | null> {
  await tx.query(`SELECT set_config('app.user_id', $1::text, true)`, [userId]);
  const { rows } = await tx.query<{ workspace_id: string }>(
    `SELECT m.workspace_id
       FROM workspace_members m JOIN workspaces w ON w.id = m.workspace_id
      WHERE m.user_id = $1 AND m.role = 'owner' AND w.archived_at IS NULL
      ORDER BY w.created_at, w.id
      LIMIT 1`,
    [userId],
  );
  return rows[0]?.workspace_id ?? null;
}

/** Grava um refresh token (só o sha256 dele). */
export async function insertRefreshToken(
  tx: Tx,
  token: {
    userId: string;
    familyId: string;
    tokenHash: Buffer;
    userAgent: string | null;
    expiresAt: Date;
  },
): Promise<void> {
  await tx.query(
    `INSERT INTO refresh_tokens (user_id, family_id, token_hash, user_agent, expires_at)
     VALUES ($1, $2, $3, $4, $5)`,
    [token.userId, token.familyId, token.tokenHash, token.userAgent, token.expiresAt],
  );
}
