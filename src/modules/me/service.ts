// Regras de negócio. Recebe o `tx` da transação e chama o repositório.
import type { Tx } from '../../db/tx.js';
import { findCurrentUser, listCurrentUserWorkspaces } from './repository.js';
import type { MeBody } from './schemas.js';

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
  return { ...user, workspaces, default_workspace_id: owned?.id ?? null };
}
