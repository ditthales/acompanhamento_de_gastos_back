// Regras de negócio. Recebe o `tx` da transação e chama o repositório.
import { withUserTx, type Tx } from '../../db/tx.js';
import { ApiError } from '../../lib/errors.js';
import { hashPassword, verifyPassword } from '../../lib/password.js';
import {
  findPasswordHash,
  revokeOtherRefreshTokens,
  updatePasswordHash,
} from '../auth/repository.js';
import type { UserBody } from '../auth/schemas.js';
import { toUserBody } from '../auth/service.js';
import {
  findCurrentUser,
  listCurrentUserWorkspaces,
  renameSelfPeople,
  updateCurrentUser,
} from './repository.js';
import type { MeBody, UpdateMeInput } from './schemas.js';

/**
 * `GET /v1/me` (BE-015): perfil e workspaces do usuário logado. `default_workspace_id` segue a
 * mesma regra do login (BE-012): o primeiro workspace, por data de criação, em que ele é owner.
 */
export async function getMe(tx: Tx): Promise<MeBody> {
  const user = await findCurrentUser(tx);
  // withUserTx já recusou usuário inexistente ou excluído com 401.
  if (!user) throw new Error('Usuário da transação não encontrado.');
  const workspaces = await listCurrentUserWorkspaces(tx);
  const owned = workspaces.find((w) => w.role === 'owner');
  return { ...toUserBody(user), workspaces, default_workspace_id: owned?.id ?? null };
}

/**
 * `PATCH /v1/me` (BE-016): grava nome, idioma, fuso e senha numa transação só; se uma parte
 * falhar, nada muda.
 *
 * - `display_name` também renomeia a pessoa "eu" de cada workspace em que o usuário é owner.
 * - Senha: confere a atual (errada → `401 INVALID_CREDENTIALS`), grava o hash da nova e revoga
 *   os refresh tokens das outras sessões. A sessão que fez o pedido (`sessionId`, o `sid` do
 *   access token) continua valendo. A atual é conferida, e o hash da nova é feito, **sem conexão**
 *   (BE-132); se a senha mudou no meio, a gravação não acontece → `401 INVALID_CREDENTIALS`.
 */
export async function updateMe(
  user: { id: string; sessionId?: string },
  input: UpdateMeInput,
): Promise<UserBody> {
  const { current_password, new_password, ...profile } = input;
  let password: { verified: string; next: string } | undefined;
  if (current_password !== undefined && new_password !== undefined) {
    const stored = await withUserTx(user.id, (tx) => findPasswordHash(tx, user.id));
    if (!stored || !(await verifyPassword(stored, current_password))) {
      throw new ApiError(401, 'INVALID_CREDENTIALS');
    }
    password = { verified: stored, next: await hashPassword(new_password) };
  }

  return withUserTx(user.id, async (tx) => {
    if (password) {
      if (!(await updatePasswordHash(tx, user.id, password.verified, password.next))) {
        throw new ApiError(401, 'INVALID_CREDENTIALS');
      }
      await revokeOtherRefreshTokens(tx, user.id, user.sessionId);
    }

    if (profile.display_name !== undefined) await renameSelfPeople(tx, profile.display_name);
    const updated = await updateCurrentUser(tx, profile);
    // withUserTx já recusou usuário inexistente ou excluído com 401.
    if (!updated) throw new Error('Usuário da transação não encontrado.');
    return toUserBody(updated);
  });
}
