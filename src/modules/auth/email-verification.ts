import { withAnonTx, type Tx } from '../../db/tx.js';
import { ApiError } from '../../lib/errors.js';
import { enqueueEmail } from '../email/outbox.js';
import {
  findUserById,
  findVerificationForUpdate,
  lockActiveUserCredential,
  markUserTokenUsed,
  setEmailVerified,
  verificationWaitSeconds,
} from './repository.js';
import { hashUserToken, issueUserToken } from './user-tokens.js';

/** Validade do link de confirmação: 3 dias. O texto do e-mail cita este prazo. */
export const VERIFICATION_TTL_MINUTES = 3 * 24 * 60;

/** Põe o link de confirmação na fila, na transação de quem chama. Cancela o anterior. */
export async function sendVerificationEmail(
  tx: Tx,
  appUrl: string,
  user: { id: string; email: string },
): Promise<void> {
  const token = await issueUserToken(tx, {
    userId: user.id,
    purpose: 'email_verification',
    email: user.email,
    ttlMinutes: VERIFICATION_TTL_MINUTES,
  });
  // O token vai no fragmento, que o navegador não envia ao servidor.
  await enqueueEmail(tx, user.email, 'confirmar_email', {
    link: `${appUrl}/confirmar-email#token=${token}`,
  });
}

/**
 * Confirma o e-mail pelo link (BE-148), sem login. Se ele já está confirmado, o mesmo link continua
 * respondendo com sucesso, mesmo usado ou vencido: quem clica duas vezes não vê um erro.
 */
export async function verifyEmail(token: string): Promise<void> {
  await withAnonTx(async (tx) => {
    const link = await findVerificationForUpdate(tx, hashUserToken(token));
    if (link?.verified) return;
    if (!link || !(await markUserTokenUsed(tx, link.id))) throw new ApiError(400, 'INVALID_TOKEN');
    await setEmailVerified(tx, link.user_id);
  });
}

/**
 * Reenvia o link ao usuário logado: 1 por minuto e 5 por dia, senão `429`. Já confirmado: não faz nada.
 * A trava enfileira pedidos simultâneos, para não passarem pelo limite juntos.
 */
export async function resendVerification(tx: Tx, appUrl: string, userId: string): Promise<void> {
  await lockActiveUserCredential(tx, userId);
  const user = await findUserById(tx, userId);
  if (!user) throw new ApiError(401, 'UNAUTHENTICATED');
  if (user.email_verified_at) return;

  const seconds = await verificationWaitSeconds(tx, userId);
  if (seconds > 0) {
    throw new ApiError(429, 'RATE_LIMITED', undefined, [{ issue: 'retry_after', seconds }]);
  }
  await sendVerificationEmail(tx, appUrl, user);
}
