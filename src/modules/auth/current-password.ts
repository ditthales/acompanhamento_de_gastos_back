import { withUserTx } from '../../db/tx.js';
import { ApiError } from '../../lib/errors.js';
import { verifyPassword } from '../../lib/password.js';
import type { LoginLockout } from './lockout.js';
import { findPasswordHash, findUserById, type UserRow } from './repository.js';

export type PasswordLockout = Pick<
  LoginLockout,
  'assertNotLocked' | 'registerFailure' | 'registerSuccess'
>;

/**
 * Confere a senha de quem já está logado, antes do que é difícil de desfazer: excluir a conta (BE-150) e
 * criar uma chave de acesso (BE-203). Conta para o bloqueio do login, com `429` e tudo: quem achou uma
 * sessão aberta não pode ficar tentando. Roda sem conexão (BE-132): quem grava depois confere de novo,
 * com `lockVerifiedCredential` e o `hash` devolvido.
 */
export async function checkCurrentPassword(
  lockout: PasswordLockout,
  userId: string,
  password: string,
): Promise<{ user: UserRow; hash: string }> {
  const { user, hash } = await withUserTx(userId, async (tx) => ({
    user: (await findUserById(tx, userId))!, // withUserTx já recusou quem não existe
    hash: await findPasswordHash(tx, userId),
  }));
  lockout.assertNotLocked(user.email);
  const ok = hash !== undefined && (await verifyPassword(hash, password));
  lockout.assertNotLocked(user.email);
  if (!ok) {
    lockout.registerFailure(user.email);
    throw new ApiError(401, 'INVALID_CREDENTIALS');
  }
  lockout.registerSuccess(user.email);
  return { user, hash };
}
