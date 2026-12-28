// Só SQL. Funções pequenas, nomeadas pelo que fazem.
import type { Tx } from '../../db/tx.js';
import { deleteOtherSubscriptions, deleteSessionSubscriptions } from '../push/repository.js';

export interface UserRow {
  id: string;
  email: string;
  display_name: string;
  locale: string;
  timezone: string;
  email_verified_at: Date | null;
  /** Conta de demonstração, dividida pelos visitantes (BE-192). */
  is_demo: boolean;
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
 * Marca o convite como usado e devolve o id e se ele era preso ao e-mail, ou nada se ele não existe, venceu, já foi usado ou é de
 * outro e-mail. Duas chamadas simultâneas se enfileiram na linha, e a segunda já o vê usado.
 */
export async function useSignupInvite(
  tx: Tx,
  codeHash: Buffer,
  email: string,
): Promise<{ id: string; email_bound: boolean } | undefined> {
  const { rows } = await tx.query<{ id: string; email_bound: boolean }>(
    `UPDATE signup_invites SET used_at = now()
      WHERE code_hash = $1 AND used_at IS NULL AND expires_at > now()
        AND (email IS NULL OR email = $2)
      RETURNING id, email IS NOT NULL AS email_bound`,
    [codeHash, email],
  );
  return rows[0];
}

/** Quem se cadastrou com o convite. */
export async function setSignupInviteUser(tx: Tx, inviteId: string, userId: string): Promise<void> {
  await tx.query('UPDATE signup_invites SET used_by = $2 WHERE id = $1', [inviteId, userId]);
}

/** Perfil público do usuário (o mesmo formato de `GET /v1/me`). */
export async function findUserById(tx: Tx, userId: string): Promise<UserRow | undefined> {
  const { rows } = await tx.query<UserRow>(
    `SELECT id, email::text AS email, display_name, locale, timezone, email_verified_at,
            is_demo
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
    `SELECT u.id, u.email::text AS email, u.display_name, u.locale, u.timezone,
            u.email_verified_at, u.is_demo, a.password_hash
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
 * O espaço que abre primeiro (BE-180): o escolhido, se continua ativo e o usuário ainda é membro. Senão, o
 * mais antigo em que ele é `owner` e, sem nenhum, o mais antigo dos outros. `null` sem espaço ativo.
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
       JOIN users u ON u.id = m.user_id
      WHERE m.user_id = $1 AND w.archived_at IS NULL
      ORDER BY w.id = u.default_workspace_id DESC NULLS LAST, m.role = 'owner' DESC,
               w.created_at, w.id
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

/** Uma sessão guardada neste navegador (BE-212). */
export interface BrowserSessionRow {
  token_hash: Buffer;
  user_id: string;
  family_id: string;
  is_demo: boolean;
  email: string;
  display_name: string;
  /** Ainda renova: nem vencida, nem revogada, nem já usada há mais que a tolerância, e de conta ativa. */
  usable: boolean;
}

/**
 * De quem são estes tokens, sem travar nem mudar nada. Primeiro as que ainda valem e, entre elas, a do
 * login mais recente: o vencimento conta a partir dele e não muda ao renovar.
 */
export async function findBrowserSessions(
  tx: Tx,
  tokenHashes: Buffer[],
  graceSeconds: number,
): Promise<BrowserSessionRow[]> {
  if (tokenHashes.length === 0) return [];
  const { rows } = await tx.query<BrowserSessionRow>(
    `SELECT t.token_hash, t.user_id, t.family_id, u.is_demo, u.email::text AS email, u.display_name,
            (t.expires_at > now() AND t.revoked_at IS NULL AND u.deleted_at IS NULL
             AND (t.used_at IS NULL OR now() - t.used_at <= make_interval(secs => $2))) AS usable
       FROM refresh_tokens t JOIN users u ON u.id = t.user_id
      WHERE t.token_hash = ANY ($1::bytea[])
      ORDER BY usable DESC, t.expires_at DESC, t.created_at DESC, t.id`,
    [tokenHashes, graceSeconds],
  );
  return rows;
}

/** Marca o refresh token como usado (rotação). */
export async function markRefreshTokenUsed(tx: Tx, id: string): Promise<void> {
  await tx.query('UPDATE refresh_tokens SET used_at = now() WHERE id = $1', [id]);
}

/**
 * Revoga todos os refresh tokens ainda não revogados da família (reuso detectado no refresh,
 * logout), e apaga o aparelho dela, que deixa de receber notificações (BE-200).
 */
export async function revokeRefreshFamily(tx: Tx, familyId: string): Promise<void> {
  await tx.query(
    'UPDATE refresh_tokens SET revoked_at = now() WHERE family_id = $1 AND revoked_at IS NULL',
    [familyId],
  );
  await deleteSessionSubscriptions(tx, familyId);
}

/**
 * `true` se a sessão não foi revogada, mesmo que já tenha vencido. Trava os tokens dela até o fim da
 * transação: uma saída simultânea espera, e então vê o que foi gravado aqui (BE-200).
 */
export async function lockActiveSession(tx: Tx, familyId: string): Promise<boolean> {
  const { rows } = await tx.query(
    'SELECT 1 FROM refresh_tokens WHERE family_id = $1 AND revoked_at IS NULL FOR SHARE',
    [familyId],
  );
  return rows.length > 0;
}

/**
 * Revoga todos os refresh tokens ainda não revogados do usuário (sair de todos os dispositivos,
 * recuperar a senha).
 */
export const revokeUserRefreshTokens = (tx: Tx, userId: string): Promise<void> =>
  revokeOtherRefreshTokens(tx, userId, undefined);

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
 *
 * Repete até não achar mais nenhum: um refresh em andamento segura a linha do token e grava o próximo,
 * que o primeiro UPDATE, ao esperar por ele, ainda não enxerga (BE-147).
 *
 * Os aparelhos das sessões que caem deixam de receber notificações (BE-200).
 */
export async function revokeOtherRefreshTokens(
  tx: Tx,
  userId: string,
  keepFamilyId: string | undefined,
): Promise<void> {
  let revoked: number | null;
  do {
    ({ rowCount: revoked } = await tx.query(
      `UPDATE refresh_tokens SET revoked_at = now()
        WHERE user_id = $1 AND revoked_at IS NULL AND family_id IS DISTINCT FROM $2::uuid`,
      [userId, keepFamilyId ?? null],
    ));
  } while (revoked);
  await deleteOtherSubscriptions(tx, userId, keepFamilyId);
}

/**
 * Quem pode recuperar a senha pelo e-mail (já normalizado): usuário ativo, menos a conta de
 * demonstração (BE-193). Ela sai na mesma consulta, para o tempo não a denunciar.
 */
export async function findUserIdForPasswordReset(
  tx: Tx,
  email: string,
): Promise<string | undefined> {
  const { rows } = await tx.query<{ id: string }>(
    'SELECT id FROM users WHERE email = $1 AND deleted_at IS NULL AND NOT is_demo',
    [email],
  );
  return rows[0]?.id;
}

/** Trava a credencial até o fim da transação. `false` se o usuário não existe ou foi excluído. */
export async function lockActiveUserCredential(tx: Tx, userId: string): Promise<boolean> {
  const { rows } = await tx.query(
    `SELECT 1 FROM auth_credentials a JOIN users u ON u.id = a.user_id
      WHERE a.user_id = $1 AND u.deleted_at IS NULL
        FOR UPDATE OF a`,
    [userId],
  );
  return rows.length > 0;
}

/** Troca o hash sem conferir o anterior (recuperar a senha, BE-147). */
export async function replacePasswordHash(
  tx: Tx,
  userId: string,
  passwordHash: string,
): Promise<void> {
  await tx.query(
    'UPDATE auth_credentials SET password_hash = $2, updated_at = now() WHERE user_id = $1',
    [userId, passwordHash],
  );
}

/** Para que serve o link: um token de uma finalidade não vale na outra. */
export type TokenPurpose = 'password_reset' | 'email_verification';

/** Quantos links o usuário pediu na última hora, contando os usados e os cancelados. */
export async function countRecentUserTokens(
  tx: Tx,
  userId: string,
  purpose: TokenPurpose,
): Promise<number> {
  const { rows } = await tx.query<{ total: number }>(
    `SELECT count(*)::int AS total FROM user_tokens
      WHERE user_id = $1 AND purpose = $2 AND created_at > now() - interval '1 hour'`,
    [userId, purpose],
  );
  return rows[0]!.total;
}

/** Cancela os links ainda não usados do usuário. */
export async function cancelUserTokens(
  tx: Tx,
  userId: string,
  purpose: TokenPurpose,
): Promise<void> {
  await tx.query(
    `UPDATE user_tokens SET used_at = now()
      WHERE user_id = $1 AND purpose = $2 AND used_at IS NULL`,
    [userId, purpose],
  );
}

/** Grava um link (só o sha256 do token). O vencimento usa o relógio do banco. */
export async function insertUserToken(
  tx: Tx,
  token: {
    userId: string;
    purpose: TokenPurpose;
    email: string;
    tokenHash: Buffer;
    ttlMinutes: number;
  },
): Promise<void> {
  await tx.query(
    `INSERT INTO user_tokens (user_id, purpose, email, token_hash, expires_at)
     VALUES ($1, $2, $3, $4, now() + make_interval(mins => $5))`,
    [token.userId, token.purpose, token.email, token.tokenHash, token.ttlMinutes],
  );
}

/** O link, se ainda vale. */
export async function findValidUserToken(
  tx: Tx,
  tokenHash: Buffer,
  purpose: TokenPurpose,
): Promise<{ id: string; user_id: string; email: string } | undefined> {
  const { rows } = await tx.query<{ id: string; user_id: string; email: string }>(
    `SELECT id, user_id, email::text AS email FROM user_tokens
      WHERE token_hash = $1 AND purpose = $2 AND used_at IS NULL AND expires_at > now()`,
    [tokenHash, purpose],
  );
  return rows[0];
}

/** Marca o link como usado. `false` se ele deixou de valer desde a consulta. */
export async function markUserTokenUsed(tx: Tx, id: string): Promise<boolean> {
  const { rowCount } = await tx.query(
    'UPDATE user_tokens SET used_at = now() WHERE id = $1 AND used_at IS NULL AND expires_at > now()',
    [id],
  );
  return rowCount === 1;
}

/** Marca o e-mail como confirmado, se ainda não estava. */
export async function setEmailVerified(tx: Tx, userId: string): Promise<void> {
  await tx.query(
    'UPDATE users SET email_verified_at = now() WHERE id = $1 AND email_verified_at IS NULL',
    [userId],
  );
}

/**
 * Link de confirmação pelo hash, valendo ou não, e se o e-mail do usuário já está confirmado. Trava as
 * duas linhas: de dois cliques simultâneos, o segundo já vê o e-mail confirmado pelo primeiro.
 */
export async function findVerificationForUpdate(
  tx: Tx,
  tokenHash: Buffer,
): Promise<{ id: string; user_id: string; verified: boolean } | undefined> {
  const { rows } = await tx.query<{ id: string; user_id: string; verified: boolean }>(
    `SELECT t.id, t.user_id, u.email_verified_at IS NOT NULL AS verified
       FROM user_tokens t JOIN users u ON u.id = t.user_id
      WHERE t.token_hash = $1 AND t.purpose = 'email_verification' AND u.deleted_at IS NULL
        FOR NO KEY UPDATE OF t, u`,
    [tokenHash],
  );
  return rows[0];
}

/**
 * Segundos até o usuário poder pedir outro link de confirmação, ou `0`: 1 minuto depois do último e no
 * máximo 5 reenvios em 24 horas. O link do cadastro conta só no minuto: ele nasce na mesma transação do
 * usuário, então tem o mesmo `created_at`.
 */
export async function verificationWaitSeconds(tx: Tx, userId: string): Promise<number> {
  const { rows } = await tx.query<{ seconds: number }>(
    `SELECT ceil(greatest(0,
              extract(epoch FROM max(t.created_at) + interval '1 minute' - now()),
              extract(epoch FROM
                (array_agg(t.created_at ORDER BY t.created_at DESC)
                   FILTER (WHERE t.created_at > u.created_at))[5] + interval '1 day' - now())
            ))::int AS seconds
       FROM user_tokens t JOIN users u ON u.id = t.user_id
      WHERE t.user_id = $1 AND t.purpose = 'email_verification'`,
    [userId],
  );
  return rows[0]!.seconds;
}

/** Prazo para desfazer a exclusão da conta (BE-150). Depois dele, a limpeza (BE-151) apaga de vez. */
export const DELETION_GRACE_DAYS = 30;

/**
 * Desfaz a exclusão da conta e desarquiva os espaços que ela arquivou: os que têm o `archived_at` igual
 * ao `deleted_at` do usuário, porque nasceram na mesma transação. `false` se não há conta excluída com o
 * e-mail, ou se o prazo passou.
 */
export async function restoreDeletedUser(tx: Tx, email: string): Promise<boolean> {
  const { rows } = await tx.query<{ id: string }>(
    `SELECT id FROM users
      WHERE email = $1 AND deleted_at > now() - make_interval(days => $2)
        FOR NO KEY UPDATE`,
    [email, DELETION_GRACE_DAYS],
  );
  const userId = rows[0]?.id;
  if (!userId) return false;

  // O RLS só deixa o dono mexer no espaço.
  await tx.query(`SELECT set_config('app.user_id', $1::text, true)`, [userId]);
  await tx.query(
    `UPDATE workspaces w SET archived_at = NULL
       FROM users u, workspace_members m
      WHERE u.id = $1 AND w.archived_at = u.deleted_at
        AND m.workspace_id = w.id AND m.user_id = u.id AND m.role = 'owner'`,
    [userId],
  );
  await tx.query('UPDATE users SET deleted_at = NULL WHERE id = $1', [userId]);
  return true;
}

/** Convite para um espaço (BE-182), se ainda vale. */
export async function findWorkspaceInvitation(tx: Tx, tokenHash: Buffer) {
  const { rows } = await tx.query<{
    inviter_name: string;
    workspace_name: string;
    email: string;
    access: 'editor' | 'viewer' | 'person';
    expires_at: Date;
    has_account: boolean;
  }>('SELECT * FROM find_invitation($1)', [tokenHash]);
  return rows[0];
}
