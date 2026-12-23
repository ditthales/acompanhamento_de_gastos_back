import { createHash, randomBytes } from 'node:crypto';
import { withAnonTx, type Tx } from '../../db/tx.js';
import { insertSignupInvite, useSignupInvite } from './repository.js';

/** Validade do convite (BE-145). */
export const INVITE_TTL_DAYS = 7;

const hashInviteCode = (code: string): Buffer => createHash('sha256').update(code).digest();

/**
 * Cria um convite de uso único, preso a `email` se informado. Devolve o código, que não fica guardado
 * em lugar nenhum: o banco só tem o hash.
 */
export async function createInvite(email: string | undefined): Promise<string> {
  const code = randomBytes(32).toString('base64url');
  await withAnonTx((tx) =>
    insertSignupInvite(tx, hashInviteCode(code), email ?? null, INVITE_TTL_DAYS),
  );
  return code;
}

/** Usa o convite na transação do cadastro. `undefined` se ele não existe ou não vale para o e-mail. */
export const consumeInvite = (tx: Tx, code: string, email: string): Promise<string | undefined> =>
  useSignupInvite(tx, hashInviteCode(code), email);

/** Link de cadastro. O código vai no fragmento, que o navegador não envia ao servidor. */
export const inviteLink = (appUrl: string, code: string): string =>
  `${appUrl}/cadastro#convite=${code}`;
