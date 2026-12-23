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

/** Grava um convite de cadastro (BE-145). O vencimento usa o relógio do banco. */
export async function insertSignupInvite(
  tx: Tx,
  codeHash: Buffer,
  email: string | null,
  ttlDays: number,
): Promise<void> {
  await tx.query(
    `INSERT INTO signup_invites (code_hash, email, expires_at)
     VALUES ($1, $2, now() + make_interval(days => $3))`,
    [codeHash, email, ttlDays],
  );
}

/**
 * Marca o convite como usado e devolve o id, ou nada se ele não existe, venceu, já foi usado ou é de
 * outro e-mail. Duas chamadas simultâneas se enfileiram na linha, e a segunda já o vê usado.
 */
export async function useSignupInvite(
  tx: Tx,
  codeHash: Buffer,
  email: string,
): Promise<string | undefined> {
  const { rows } = await tx.query<{ id: string }>(
    `UPDATE signup_invites SET used_at = now()
      WHERE code_hash = $1 AND used_at IS NULL AND expires_at > now()
        AND (email IS NULL OR email = $2)
      RETURNING id`,
    [codeHash, email],
  );
  return rows[0]?.id;
}

/** Quem se cadastrou com o convite. */
export async function setSignupInviteUser(tx: Tx, inviteId: string, userId: string): Promise<void> {
  await tx.query('UPDATE signup_invites SET used_by = $2 WHERE id = $1', [inviteId, userId]);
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

/**
 * `true` se o usuário continua ativo e com o hash que foi conferido fora da transação (BE-132).
 * Trava a credencial até o fim da transação: uma troca de senha simultânea espera o login gravar a
 * sessão e só então a revoga.
 */
export async function lockVerifiedCredential(
  tx: Tx,
  userId: string,
  verifiedHash: string,
): Promise<boolean> {
  const { rows } = await tx.query(
    `SELECT 1 FROM auth_credentials a JOIN users u ON u.id = a.user_id
      WHERE a.user_id = $1 AND a.password_hash = $2 AND u.deleted_at IS NULL
        FOR UPDATE OF a`,
    [userId, verifiedHash],
  );
  return rows.length > 0;
}

/**
 * Troca o hash da senha (rehash no login, troca de senha no BE-016), se ele ainda é o que foi
 * conferido fora da transação (`verifiedHash`, BE-132). `false` se mudou no meio: nada é gravado.
 */
export async function updatePasswordHash(
  tx: Tx,
  userId: string,
  verifiedHash: string,
  passwordHash: string,
): Promise<boolean> {
  const { rowCount } = await tx.query(
    `UPDATE auth_credentials SET password_hash = $1, updated_at = now()
      WHERE user_id = $2 AND password_hash = $3`,
    [passwordHash, userId, verifiedHash],
  );
  return rowCount === 1;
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

export interface RefreshTokenRow {
  id: string;
  user_id: string;
  family_id: string;
  expires_at: Date;
  /** `expires_at` já passou (pelo relógio do banco). */
  expired: boolean;
  revoked: boolean;
  used: boolean;
  /** Foi usado há no máximo `graceSeconds` (tolerância de duas abas renovando juntas). */
  used_within_grace: boolean;
  /** O dono não foi excluído (`users.deleted_at IS NULL`). */
  user_active: boolean;
}

/**
 * Refresh token pelo `sha256`, com a linha travada (`FOR UPDATE`): dois refresh simultâneos
 * com o mesmo cookie se enfileiram, e o segundo já vê o `used_at` do primeiro. As comparações
 * de tempo usam o relógio do banco (`now()`), o mesmo que grava `used_at`.
 */
export async function findRefreshTokenForUpdate(
  tx: Tx,
  tokenHash: Buffer,
  graceSeconds: number,
): Promise<RefreshTokenRow | undefined> {
  const { rows } = await tx.query<RefreshTokenRow>(
    `SELECT t.id, t.user_id, t.family_id, t.expires_at,
            t.expires_at <= now()                                          AS expired,
            t.revoked_at IS NOT NULL                                       AS revoked,
            t.used_at IS NOT NULL                                          AS used,
            coalesce(now() - t.used_at <= make_interval(secs => $2), false) AS used_within_grace,
            u.deleted_at IS NULL                                           AS user_active
       FROM refresh_tokens t JOIN users u ON u.id = t.user_id
      WHERE t.token_hash = $1
        FOR UPDATE OF t`,
    [tokenHash, graceSeconds],
  );
  return rows[0];
}

/** Marca o refresh token como usado (rotação). */
export async function markRefreshTokenUsed(tx: Tx, id: string): Promise<void> {
  await tx.query('UPDATE refresh_tokens SET used_at = now() WHERE id = $1', [id]);
}

/**
 * Revoga todos os refresh tokens ainda não revogados da família (reuso detectado no refresh,
 * logout).
 */
export async function revokeRefreshFamily(tx: Tx, familyId: string): Promise<void> {
  await tx.query(
    'UPDATE refresh_tokens SET revoked_at = now() WHERE family_id = $1 AND revoked_at IS NULL',
    [familyId],
  );
}

/** Dono e família de um refresh token pelo `sha256`, sem checar validade (logout, BE-014). */
export async function findRefreshTokenOwner(
  tx: Tx,
  tokenHash: Buffer,
): Promise<{ user_id: string; family_id: string } | undefined> {
  const { rows } = await tx.query<{ user_id: string; family_id: string }>(
    'SELECT user_id, family_id FROM refresh_tokens WHERE token_hash = $1',
    [tokenHash],
  );
  return rows[0];
}

/** Revoga todos os refresh tokens ainda não revogados do usuário (sair de todos os dispositivos). */
export async function revokeUserRefreshTokens(tx: Tx, userId: string): Promise<void> {
  await tx.query(
    'UPDATE refresh_tokens SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL',
    [userId],
  );
}

/** Hash da senha do usuário (troca de senha, BE-016). */
export async function findPasswordHash(tx: Tx, userId: string): Promise<string | undefined> {
  const { rows } = await tx.query<{ password_hash: string }>(
    'SELECT password_hash FROM auth_credentials WHERE user_id = $1',
    [userId],
  );
  return rows[0]?.password_hash;
}

/**
 * Revoga os refresh tokens ainda não revogados do usuário, menos os da família `keepFamilyId`
 * (troca de senha, BE-016: derruba as outras sessões e mantém a atual). Sem `keepFamilyId`,
 * revoga todos.
 */
export async function revokeOtherRefreshTokens(
  tx: Tx,
  userId: string,
  keepFamilyId: string | undefined,
): Promise<void> {
  await tx.query(
    `UPDATE refresh_tokens SET revoked_at = now()
      WHERE user_id = $1 AND revoked_at IS NULL AND family_id IS DISTINCT FROM $2::uuid`,
    [userId, keepFamilyId ?? null],
  );
}
