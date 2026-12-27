// Só SQL. Funções pequenas, nomeadas pelo que fazem. `agent_grants` não tem RLS: toda consulta da tela
// filtra por espaço e, menos para o dono, por pessoa.
import type { Tx } from '../../db/tx.js';

export type AgentScope = 'finance:read' | 'finance:write';

export interface GrantRow {
  id: string;
  user_id: string;
  user_name: string;
  kind: 'token' | 'oauth';
  name: string;
  scopes: AgentScope[];
  created_at: Date;
  expires_at: Date;
  last_used_at: Date | null;
}

const COLUMNS = `g.id, g.user_id, u.display_name AS user_name, g.kind, g.name, g.scopes,
                 g.created_at, g.expires_at, g.last_used_at`;

/** Faz as criações da mesma pessoa no mesmo espaço rodarem uma de cada vez, para o limite valer. */
export async function lockGrants(tx: Tx, workspaceId: string, userId: string): Promise<void> {
  await tx.query(
    `SELECT pg_advisory_xact_lock(hashtextextended('agent_grants:' || $1::text || $2::text, 0))`,
    [workspaceId, userId],
  );
}

export async function countActiveGrants(
  tx: Tx,
  workspaceId: string,
  userId: string,
): Promise<number> {
  const { rows } = await tx.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM agent_grants
      WHERE workspace_id = $1 AND user_id = $2 AND revoked_at IS NULL AND expires_at > now()`,
    [workspaceId, userId],
  );
  return rows[0]!.n;
}

export async function insertTokenGrant(
  tx: Tx,
  workspaceId: string,
  userId: string,
  grant: {
    id: string | undefined;
    name: string;
    scopes: AgentScope[];
    tokenHash: Buffer;
    days: number;
  },
): Promise<GrantRow> {
  const { rows } = await tx.query<GrantRow>(
    `WITH g AS (
       INSERT INTO agent_grants (id, workspace_id, user_id, kind, name, scopes, token_hash, expires_at)
       VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, $3, 'token', $4, $5, $6,
               now() + make_interval(days => $7))
       RETURNING *)
     SELECT ${COLUMNS} FROM g JOIN users u ON u.id = g.user_id`,
    [grant.id ?? null, workspaceId, userId, grant.name, grant.scopes, grant.tokenHash, grant.days],
  );
  return rows[0]!;
}

export async function insertOauthGrant(
  tx: Tx,
  grant: {
    workspaceId: string;
    userId: string;
    name: string;
    clientId: string;
    scopes: AgentScope[];
    days: number;
  },
): Promise<string> {
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO agent_grants (workspace_id, user_id, kind, name, client_id, scopes, expires_at)
     VALUES ($1, $2, 'oauth', $3, $4, $5, now() + make_interval(days => $6)) RETURNING id`,
    [grant.workspaceId, grant.userId, grant.name, grant.clientId, grant.scopes, grant.days],
  );
  return rows[0]!.id;
}

/** As não revogadas, inclusive as vencidas, da mais nova para a mais antiga. Sem `userId`, de todos. */
export async function listGrants(
  tx: Tx,
  workspaceId: string,
  userId: string | undefined,
): Promise<GrantRow[]> {
  const { rows } = await tx.query<GrantRow>(
    `SELECT ${COLUMNS} FROM agent_grants g JOIN users u ON u.id = g.user_id
      WHERE g.workspace_id = $1 AND ($2::uuid IS NULL OR g.user_id = $2) AND g.revoked_at IS NULL
      ORDER BY g.created_at DESC, g.id`,
    [workspaceId, userId ?? null],
  );
  return rows;
}

/** `false` se não existe, já foi revogada ou é de outra pessoa (com `userId`). */
export async function revokeGrant(
  tx: Tx,
  workspaceId: string,
  grantId: string,
  userId: string | undefined,
): Promise<boolean> {
  const { rowCount } = await tx.query(
    `UPDATE agent_grants SET revoked_at = now()
      WHERE workspace_id = $1 AND id = $2 AND ($3::uuid IS NULL OR user_id = $3)
        AND revoked_at IS NULL`,
    [workspaceId, grantId, userId ?? null],
  );
  return rowCount === 1;
}

/** Revoga todas do espaço (BE-180) ou, com `userId`, as de uma pessoa nele (BE-181). */
export async function revokeWorkspaceGrants(
  tx: Tx,
  workspaceId: string,
  userId?: string,
): Promise<void> {
  await tx.query(
    `UPDATE agent_grants SET revoked_at = now()
      WHERE workspace_id = $1 AND ($2::uuid IS NULL OR user_id = $2) AND revoked_at IS NULL`,
    [workspaceId, userId ?? null],
  );
}

/** Revoga sem conferir de quem é: para o próprio servidor, quando a credencial vazou. */
export async function revokeLeakedGrant(tx: Tx, grantId: string): Promise<void> {
  await tx.query(
    `UPDATE agent_grants SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL`,
    [grantId],
  );
}

export interface ActiveGrant {
  id: string;
  workspace_id: string;
  user_id: string;
  scopes: AgentScope[];
  /** O último uso anotado tem mais de um minuto (ou não há): hora de anotar de novo. */
  touch: boolean;
}

/**
 * A autorização de um token que ainda vale, criado à mão ou emitido por OAuth (BE-166): não revogada,
 * não vencida e de conta não excluída.
 */
export async function findActiveGrantByToken(
  tx: Tx,
  tokenHash: Buffer,
): Promise<ActiveGrant | undefined> {
  const { rows } = await tx.query<ActiveGrant>(
    `SELECT g.id, g.workspace_id, g.user_id, g.scopes,
            COALESCE(g.last_used_at < now() - interval '1 minute', true) AS touch
       FROM agent_grants g JOIN users u ON u.id = g.user_id
      WHERE (g.token_hash = $1
             OR g.id = (SELECT t.grant_id FROM agent_tokens t
                         WHERE t.token_hash = $1 AND t.kind = 'access' AND t.expires_at > now()))
        AND g.revoked_at IS NULL AND g.expires_at > now()
        AND u.deleted_at IS NULL`,
    [tokenHash],
  );
  return rows[0];
}

export async function touchGrant(tx: Tx, grantId: string): Promise<void> {
  await tx.query(`UPDATE agent_grants SET last_used_at = now() WHERE id = $1`, [grantId]);
}

/** Para quem avisar que um agente foi autorizado, e como chamar o espaço. */
export async function findGrantNotice(
  tx: Tx,
  workspaceId: string,
  userId: string,
): Promise<{ email: string; workspace: string }> {
  const { rows } = await tx.query<{ email: string; workspace: string }>(
    `SELECT u.email::text AS email, w.name AS workspace
       FROM users u, workspaces w WHERE u.id = $2 AND w.id = $1`,
    [workspaceId, userId],
  );
  return rows[0]!;
}

export async function insertGrantToken(
  tx: Tx,
  grantId: string,
  kind: 'access' | 'refresh',
  tokenHash: Buffer,
  seconds: number,
): Promise<void> {
  await tx.query(
    `INSERT INTO agent_tokens (grant_id, kind, token_hash, expires_at)
     VALUES ($1, $2, $3, now() + make_interval(secs => $4))`,
    [grantId, kind, tokenHash, seconds],
  );
}

export interface GrantTokenRow {
  id: string;
  grant_id: string;
  kind: 'access' | 'refresh';
  client_id: string;
  workspace_id: string;
  scopes: AgentScope[];
  /** Token e autorização no prazo, não revogada, de conta não excluída. */
  active: boolean;
  used: boolean;
  used_within_grace: boolean;
}

/** O token, travado: duas renovações com o mesmo passam uma de cada vez. */
export async function lockGrantToken(
  tx: Tx,
  tokenHash: Buffer,
  graceSeconds: number,
): Promise<GrantTokenRow | undefined> {
  const { rows } = await tx.query<GrantTokenRow>(
    `SELECT t.id, t.grant_id, t.kind, g.client_id, g.workspace_id, g.scopes,
            (t.expires_at > now() AND g.expires_at > now() AND g.revoked_at IS NULL
             AND u.deleted_at IS NULL) AS active,
            t.used_at IS NOT NULL AS used,
            COALESCE(now() - t.used_at <= make_interval(secs => $2), false) AS used_within_grace
       FROM agent_tokens t
       JOIN agent_grants g ON g.id = t.grant_id
       JOIN users u ON u.id = g.user_id
      WHERE t.token_hash = $1 FOR UPDATE OF t`,
    [tokenHash, graceSeconds],
  );
  return rows[0];
}

export async function markGrantTokenUsed(tx: Tx, tokenId: string): Promise<void> {
  await tx.query(`UPDATE agent_tokens SET used_at = now() WHERE id = $1`, [tokenId]);
}

export async function extendGrant(tx: Tx, grantId: string, days: number): Promise<void> {
  await tx.query(
    `UPDATE agent_grants SET expires_at = now() + make_interval(days => $2) WHERE id = $1`,
    [grantId, days],
  );
}
