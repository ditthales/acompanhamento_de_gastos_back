import { withAnonTx } from '../../db/tx.js';
import { ApiError } from '../../lib/errors.js';
import { hashPassword } from '../../lib/password.js';
import { enqueueEmail } from '../email/outbox.js';
import type { LoginLockout } from './lockout.js';
import {
  countRecentUserTokens,
  findUserIdForPasswordReset,
  findValidUserToken,
  lockActiveUserCredential,
  markUserTokenUsed,
  replacePasswordHash,
  revokeUserRefreshTokens,
  setEmailVerified,
} from './repository.js';
import type { ResetPasswordInput } from './schemas.js';
import { hashUserToken, issueUserToken } from './user-tokens.js';

/** Validade do link de recuperação. O texto do e-mail cita este prazo. */
export const RESET_TTL_MINUTES = 60;
/** Pedidos por hora de cada conta. Os outros são ignorados, com a mesma resposta. */
export const RESET_MAX_PER_HOUR = 3;

/** Link de recuperação. O token vai no fragmento, que o navegador não envia ao servidor. */
const resetLink = (appUrl: string, token: string): string =>
  `${appUrl}/redefinir-senha#token=${token}`;

/**
 * Pedido de recuperação (BE-147): cancela o link anterior e põe o novo na fila de e-mails. Sem conta
 * ativa com o e-mail, ou acima do limite, não faz nada. Quem chama **não espera** o resultado: o tempo
 * da resposta contaria se a conta existe.
 */
export async function requestPasswordReset(appUrl: string, email: string): Promise<void> {
  await withAnonTx(async (tx) => {
    const userId = await findUserIdForPasswordReset(tx, email);
    // A trava enfileira pedidos simultâneos: sem ela, todos passariam pelo limite juntos.
    if (!userId || !(await lockActiveUserCredential(tx, userId))) return;
    if ((await countRecentUserTokens(tx, userId, 'password_reset')) >= RESET_MAX_PER_HOUR) return;

    const token = await issueUserToken(tx, {
      userId,
      purpose: 'password_reset',
      email,
      ttlMinutes: RESET_TTL_MINUTES,
    });
    await enqueueEmail(tx, email, 'recuperar_senha', { link: resetLink(appUrl, token) });
  });
}

/**
 * Troca da senha pelo link (BE-147). Token desconhecido, usado, cancelado, vencido ou de usuário
 * excluído → `400 INVALID_TOKEN`.
 *
 * O token é conferido antes do hash (que é lento e roda sem conexão, BE-132) e de novo na transação que
 * grava, com a credencial travada: de duas trocas simultâneas com o mesmo link, só uma vale. Um login
 * com a senha antiga que esteja no meio termina antes, e a sessão dele cai junto com as outras.
 */
export async function resetPassword(
  lockout: Pick<LoginLockout, 'registerSuccess'>,
  input: ResetPasswordInput,
  appUrl: string,
): Promise<void> {
  const tokenHash = hashUserToken(input.token);
  const invalid = () => new ApiError(400, 'INVALID_TOKEN');

  const found = await withAnonTx((tx) => findValidUserToken(tx, tokenHash, 'password_reset'));
  if (!found) throw invalid();
  const passwordHash = await hashPassword(input.new_password);

  await withAnonTx(async (tx) => {
    if (!(await lockActiveUserCredential(tx, found.user_id))) throw invalid();
    if (!(await markUserTokenUsed(tx, found.id))) throw invalid();
    await replacePasswordHash(tx, found.user_id, passwordHash);
    await revokeUserRefreshTokens(tx, found.user_id);
    await setEmailVerified(tx, found.user_id); // o link chegou ao e-mail dela (BE-148)
    await enqueueEmail(tx, found.email, 'senha_alterada', {
      agentsLink: `${appUrl}/configuracoes/agentes`,
    });
  });
  lockout.registerSuccess(found.email);
}
