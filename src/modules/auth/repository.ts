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
