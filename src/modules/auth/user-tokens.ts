import { createHash, randomBytes } from 'node:crypto';
import type { Tx } from '../../db/tx.js';
import { cancelUserTokens, insertUserToken, type TokenPurpose } from './repository.js';

export const hashUserToken = (token: string): Buffer => createHash('sha256').update(token).digest();

/**
 * Cancela os links anteriores da mesma finalidade e cria outro (BE-147, BE-148). Devolve o token, que
 * não fica guardado: o banco só tem o hash.
 */
export async function issueUserToken(
  tx: Tx,
  link: { userId: string; purpose: TokenPurpose; email: string; ttlMinutes: number },
): Promise<string> {
  const token = randomBytes(32).toString('base64url');
  await cancelUserTokens(tx, link.userId, link.purpose);
  await insertUserToken(tx, { ...link, tokenHash: hashUserToken(token) });
  return token;
}
