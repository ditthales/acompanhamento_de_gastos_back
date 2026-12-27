import { withAnonTx, type Tx } from '../../db/tx.js';
import { ApiError } from '../../lib/errors.js';
import type { InvitationPreviewBody } from '../invitations/schemas.js';
import { findWorkspaceInvitation } from './repository.js';
import { hashUserToken } from './user-tokens.js';

/** `GET /v1/invitations/{token}` (BE-182), sem login: quem abre o link pode ainda não ter conta. */
export async function previewInvitation(token: string): Promise<InvitationPreviewBody> {
  const row = await withAnonTx((tx) => findWorkspaceInvitation(tx, hashUserToken(token)));
  if (!row) throw new ApiError(400, 'INVALID_TOKEN');
  return { ...row, expires_at: row.expires_at.toISOString() };
}

/**
 * Um convite para um espaço também autoriza o cadastro do e-mail convidado. Ele não é gasto aqui: a
 * pessoa ainda vai aceitá-lo, já logada.
 */
export async function invitationAllowsSignup(tx: Tx, token: string, email: string) {
  return (await findWorkspaceInvitation(tx, hashUserToken(token)))?.email.toLowerCase() === email;
}
