// Regras de negócio. Recebe o `tx` da transação e chama o repositório.
import { withUserTx, type Tx } from '../../db/tx.js';
import { ApiError } from '../../lib/errors.js';
import { hashPassword, verifyPassword } from '../../lib/password.js';
import type { LoginLockout } from '../auth/lockout.js';
import {
  DELETION_GRACE_DAYS,
  findPasswordHash,
  getDefaultWorkspaceId,
  lockVerifiedCredential,
  revokeOtherRefreshTokens,
  revokeUserRefreshTokens,
  updatePasswordHash,
} from '../auth/repository.js';
import type { UserBody } from '../auth/schemas.js';
import { toUserBody } from '../auth/service.js';
import { enqueueEmail } from '../email/outbox.js';
import {
  archiveWorkspaces,
  findCurrentUser,
  listCurrentUserWorkspaces,
  lockSoleOwnedWorkspaces,
  renameSelfPeople,
  setDefaultWorkspace,
  softDeleteCurrentUser,
  updateCurrentUser,
} from './repository.js';
import type { MeBody, UpdateMeInput } from './schemas.js';

/**
 * `GET /v1/me` (BE-015): perfil e workspaces do usuário logado. `default_workspace_id` segue a
 * mesma regra do login (BE-012, BE-180).
 */
export async function getMe(tx: Tx): Promise<MeBody> {
  const user = await findCurrentUser(tx);
  // withUserTx já recusou usuário inexistente ou excluído com 401.
  if (!user) throw new Error('Usuário da transação não encontrado.');
  const workspaces = await listCurrentUserWorkspaces(tx);
  return {
    ...toUserBody(user),
    workspaces,
    default_workspace_id: await getDefaultWorkspaceId(tx, user.id),
  };
}

/**
 * `PATCH /v1/me` (BE-016): grava nome, idioma, fuso e senha numa transação só; se uma parte
 * falhar, nada muda.
 *
 * - `display_name` também renomeia a pessoa "eu" de cada workspace que o usuário criou.
 * - `default_workspace_id` arquivado, ou de que ele não é membro → `422 INVALID_REFERENCE` (BE-180).
 * - Senha: confere a atual (errada → `401 INVALID_CREDENTIALS`), grava o hash da nova e revoga
 *   os refresh tokens das outras sessões. A sessão que fez o pedido (`sessionId`, o `sid` do
 *   access token) continua valendo. A atual é conferida, e o hash da nova é feito, **sem conexão**
 *   (BE-132); se a senha mudou no meio, a gravação não acontece → `401 INVALID_CREDENTIALS`.
 */
export async function updateMe(
  user: { id: string; sessionId?: string },
  input: UpdateMeInput,
): Promise<UserBody> {
  const { current_password, new_password, default_workspace_id, ...profile } = input;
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

    if (default_workspace_id !== undefined) {
      if (!(await setDefaultWorkspace(tx, default_workspace_id))) {
        throw new ApiError(422, 'INVALID_REFERENCE', undefined, [
          { field: 'default_workspace_id', issue: 'not_found' },
        ]);
      }
    }
    if (profile.display_name !== undefined) await renameSelfPeople(tx, profile.display_name);
    const updated = await updateCurrentUser(tx, profile);
    // withUserTx já recusou usuário inexistente ou excluído com 401.
    if (!updated) throw new Error('Usuário da transação não encontrado.');
    return toUserBody(updated);
  });
}

/**
 * `DELETE /v1/me` (BE-150): exclui a conta, com 30 dias para desistir (`restore-user`). Numa transação:
 * arquiva os espaços em que ela é a única dona, preenche `deleted_at`, encerra as sessões e põe o aviso
 * na fila. A partir daí, `withUserTx` recusa os access tokens que ainda não venceram.
 *
 * - A senha é conferida sem conexão (BE-132) e conta para o bloqueio do login, com `429` e tudo: quem
 *   achou uma sessão aberta não pode ficar tentando.
 * - Espaço com outros membros e nenhum outro dono → `409 LAST_OWNER`, e nada muda.
 */
export async function deleteMe(
  lockout: Pick<LoginLockout, 'assertNotLocked' | 'registerFailure' | 'registerSuccess'>,
  userId: string,
  password: string,
): Promise<void> {
  const { email, stored } = await withUserTx(userId, async (tx) => ({
    email: (await findCurrentUser(tx))!.email,
    stored: await findPasswordHash(tx, userId),
  }));
  lockout.assertNotLocked(email);
  const ok = stored !== undefined && (await verifyPassword(stored, password));
  lockout.assertNotLocked(email);
  if (!ok) {
    lockout.registerFailure(email);
    throw new ApiError(401, 'INVALID_CREDENTIALS');
  }
  lockout.registerSuccess(email);

  await withUserTx(userId, async (tx) => {
    if (!(await lockVerifiedCredential(tx, userId, stored))) {
      throw new ApiError(401, 'INVALID_CREDENTIALS');
    }
    const owned = await lockSoleOwnedWorkspaces(tx);
    const shared = owned.filter((w) => w.shared);
    if (shared.length > 0) {
      throw new ApiError(
        409,
        'LAST_OWNER',
        undefined,
        shared.map((w) => ({ issue: 'last_owner', workspace_id: w.id, name: w.name })),
      );
    }
    await archiveWorkspaces(
      tx,
      owned.map((w) => w.id),
    );
    const { until } = await softDeleteCurrentUser(tx, DELETION_GRACE_DAYS);
    await revokeUserRefreshTokens(tx, userId);
    await enqueueEmail(tx, email, 'conta_excluida', { until });
  });
}
