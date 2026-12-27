// Só SQL. Funções pequenas, nomeadas pelo que fazem. As tabelas não têm RLS: toda consulta das rotas de
// `/v1/me` filtra por pessoa.
import type { Tx } from '../../db/tx.js';

/** Grava um desafio. Sem `userId`, é de entrada. */
export async function insertChallenge(
  tx: Tx,
  c: { hash: Buffer; userId: string | null; ttlSeconds: number },
): Promise<void> {
  await tx.query(
    `INSERT INTO passkey_challenges (challenge_hash, user_id, expires_at)
     VALUES ($1, $2, now() + make_interval(secs => $3))`,
    [c.hash, c.userId, c.ttlSeconds],
  );
}

/** Usa o desafio: apaga e diz se valia para essa pessoa (ou, com `null`, para entrar). */
export async function consumeChallenge(
  tx: Tx,
  hash: Buffer,
  userId: string | null,
): Promise<boolean> {
  const { rows } = await tx.query<{ valid: boolean }>(
    `DELETE FROM passkey_challenges
      WHERE challenge_hash = $1 AND user_id IS NOT DISTINCT FROM $2::uuid
      RETURNING expires_at > now() AS valid`,
    [hash, userId],
  );
  return rows[0]?.valid ?? false;
}

export interface PasskeyRow {
  id: string;
  name: string;
  created_at: Date;
  last_used_at: Date | null;
}

const PUBLIC_COLUMNS = 'id, name, created_at, last_used_at';

export async function listPasskeys(tx: Tx, userId: string): Promise<PasskeyRow[]> {
  const { rows } = await tx.query<PasskeyRow>(
    `SELECT ${PUBLIC_COLUMNS} FROM passkeys WHERE user_id = $1 ORDER BY created_at DESC, id`,
    [userId],
  );
  return rows;
}

/** As chaves que o aparelho não deve criar de novo. */
export async function listCredentials(
  tx: Tx,
  userId: string,
): Promise<{ credential_id: Buffer; transports: string[] }[]> {
  const { rows } = await tx.query<{ credential_id: Buffer; transports: string[] }>(
    'SELECT credential_id, transports FROM passkeys WHERE user_id = $1',
    [userId],
  );
  return rows;
}

/** `undefined` se essa chave já está cadastrada, para esta ou outra pessoa. */
export async function insertPasskey(
  tx: Tx,
  p: {
    userId: string;
    credentialId: Buffer;
    publicKey: Buffer;
    signCount: number;
    transports: string[];
    name: string;
  },
): Promise<PasskeyRow | undefined> {
  const { rows } = await tx.query<PasskeyRow>(
    `INSERT INTO passkeys (user_id, credential_id, public_key, sign_count, transports, name)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (credential_id) DO NOTHING
     RETURNING ${PUBLIC_COLUMNS}`,
    [p.userId, p.credentialId, p.publicKey, p.signCount, p.transports, p.name],
  );
  return rows[0];
}

export async function renamePasskey(
  tx: Tx,
  userId: string,
  id: string,
  name: string,
): Promise<PasskeyRow | undefined> {
  const { rows } = await tx.query<PasskeyRow>(
    `UPDATE passkeys SET name = $3 WHERE id = $2 AND user_id = $1 RETURNING ${PUBLIC_COLUMNS}`,
    [userId, id, name],
  );
  return rows[0];
}

export async function deletePasskey(tx: Tx, userId: string, id: string): Promise<boolean> {
  const { rowCount } = await tx.query('DELETE FROM passkeys WHERE id = $2 AND user_id = $1', [
    userId,
    id,
  ]);
  return rowCount === 1;
}

export interface CredentialRow {
  id: string;
  user_id: string;
  public_key: Buffer;
  sign_count: number;
}

export async function findCredential(
  tx: Tx,
  credentialId: Buffer,
): Promise<CredentialRow | undefined> {
  const { rows } = await tx.query<CredentialRow>(
    'SELECT id, user_id, public_key, sign_count FROM passkeys WHERE credential_id = $1',
    [credentialId],
  );
  return rows[0];
}

/**
 * Registra o uso. `false` se a chave foi apagada desde a conferência, ou se outra entrada já passou deste
 * contador.
 */
export async function markPasskeyUsed(tx: Tx, id: string, signCount: number): Promise<boolean> {
  const { rowCount } = await tx.query(
    `UPDATE passkeys SET sign_count = $2, last_used_at = now()
      WHERE id = $1 AND (sign_count < $2 OR (sign_count = 0 AND $2 = 0))`,
    [id, signCount],
  );
  return rowCount === 1;
}
