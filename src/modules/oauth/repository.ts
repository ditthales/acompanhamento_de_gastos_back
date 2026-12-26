// Só SQL. `oauth_requests` e `oauth_codes` não têm RLS.
import type { Tx } from '../../db/tx.js';
import type { AgentScope } from '../agents/repository.js';

export interface AuthorizationRequest {
  client_id: string;
  client_name: string;
  redirect_uri: string;
  state: string;
  code_challenge: string;
  resource: string;
  scopes: AgentScope[];
}

export interface RequestRow extends AuthorizationRequest {
  id: string;
  expires_at: Date;
}

export async function insertRequest(
  tx: Tx,
  r: AuthorizationRequest,
  seconds: number,
): Promise<string> {
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO oauth_requests (client_id, client_name, redirect_uri, state, code_challenge,
                                 resource, scopes, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, now() + make_interval(secs => $8))
     RETURNING id`,
    [
      r.client_id,
      r.client_name,
      r.redirect_uri,
      r.state,
      r.code_challenge,
      r.resource,
      r.scopes,
      seconds,
    ],
  );
  return rows[0]!.id;
}

const REQUEST_COLUMNS = `id, client_id, client_name, redirect_uri, state, code_challenge, resource,
                         scopes, expires_at`;

export async function findRequest(tx: Tx, id: string): Promise<RequestRow | undefined> {
  const { rows } = await tx.query<RequestRow>(
    `SELECT ${REQUEST_COLUMNS} FROM oauth_requests WHERE id = $1 AND expires_at > now()`,
    [id],
  );
  return rows[0];
}

/** Tira o pedido da fila: só uma resposta o encontra. */
export async function takeRequest(tx: Tx, id: string): Promise<RequestRow | undefined> {
  const { rows } = await tx.query<RequestRow>(
    `DELETE FROM oauth_requests WHERE id = $1 AND expires_at > now() RETURNING ${REQUEST_COLUMNS}`,
    [id],
  );
  return rows[0];
}

export async function insertCode(
  tx: Tx,
  request: AuthorizationRequest,
  workspaceId: string,
  userId: string,
  codeHash: Buffer,
  seconds: number,
): Promise<void> {
  await tx.query(
    `INSERT INTO oauth_codes (code_hash, client_id, client_name, redirect_uri, code_challenge,
                              workspace_id, user_id, scopes, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now() + make_interval(secs => $9))`,
    [
      codeHash,
      request.client_id,
      request.client_name,
      request.redirect_uri,
      request.code_challenge,
      workspaceId,
      userId,
      request.scopes,
      seconds,
    ],
  );
}

export interface CodeRow {
  id: string;
  client_id: string;
  client_name: string;
  redirect_uri: string;
  code_challenge: string;
  workspace_id: string;
  user_id: string;
  scopes: AgentScope[];
  /** Fora do prazo, ou de conta excluída. */
  expired: boolean;
  used: boolean;
  grant_id: string | null;
}

/** O código, travado: duas trocas ao mesmo tempo passam uma de cada vez. */
export async function lockCode(tx: Tx, codeHash: Buffer): Promise<CodeRow | undefined> {
  const { rows } = await tx.query<CodeRow>(
    `SELECT c.id, c.client_id, c.client_name, c.redirect_uri, c.code_challenge, c.workspace_id,
            c.user_id, c.scopes, c.grant_id, c.used_at IS NOT NULL AS used,
            (c.expires_at <= now() OR u.deleted_at IS NOT NULL) AS expired
       FROM oauth_codes c JOIN users u ON u.id = c.user_id
      WHERE c.code_hash = $1 FOR UPDATE OF c`,
    [codeHash],
  );
  return rows[0];
}

export async function markCodeUsed(tx: Tx, codeId: string, grantId: string): Promise<void> {
  await tx.query(`UPDATE oauth_codes SET used_at = now(), grant_id = $2 WHERE id = $1`, [
    codeId,
    grantId,
  ]);
}
