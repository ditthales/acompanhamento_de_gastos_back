// Regras de negócio. Recebe o `tx` da transação e chama o repositório.
import type { Tx } from '../../db/tx.js';
import { listCurrentUserWorkspaces } from '../me/repository.js';
import type { WorkspaceListBody } from './schemas.js';

/**
 * `GET /v1/workspaces` (BE-020): mesma lista de `GET /v1/me` (BE-015), com o papel do usuário em
 * cada workspace.
 */
export async function listWorkspaces(tx: Tx): Promise<WorkspaceListBody> {
  return { items: await listCurrentUserWorkspaces(tx) };
}
