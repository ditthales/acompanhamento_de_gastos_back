// Regras de negócio. Recebe o `tx` da transação e chama o repositório.
import type { Tx } from '../../db/tx.js';
import { ApiError } from '../../lib/errors.js';
import type { Role } from '../../plugins/workspace.js';
import { listCurrentUserWorkspaces } from '../me/repository.js';
import { findWorkspaceDetail, renameWorkspace } from './repository.js';
import type { WorkspaceMembershipBody } from '../me/schemas.js';
import type { UpdateWorkspaceInput, WorkspaceDetailBody, WorkspaceListBody } from './schemas.js';

/**
 * `GET /v1/workspaces` (BE-020): mesma lista de `GET /v1/me` (BE-015), com o papel do usuário em
 * cada workspace.
 */
export async function listWorkspaces(tx: Tx): Promise<WorkspaceListBody> {
  return { items: await listCurrentUserWorkspaces(tx) };
}

/**
 * `GET {ws}` (BE-021): detalhe do workspace com contadores. O papel vem do `withWorkspace`
 * (BE-007), que já devolveu `404` para quem não é membro.
 */
export async function getWorkspace(
  tx: Tx,
  ws: { id: string; role: Role },
): Promise<WorkspaceDetailBody> {
  const row = await findWorkspaceDetail(tx, ws.id);
  // Só acontece numa corrida com a remoção do workspace; o RLS esconde a linha.
  if (!row) throw new ApiError(404, 'WORKSPACE_NOT_FOUND');
  return {
    id: row.id,
    name: row.name,
    currency: row.currency,
    role: ws.role,
    created_at: row.created_at.toISOString(),
    accounts_count: row.accounts_count,
    people_count: row.people_count,
    cycles_count: row.cycles_count,
    open_cycle_id: row.open_cycle_id,
  };
}

/**
 * `PATCH {ws}` (BE-022): renomeia o workspace. O `withWorkspace` já barrou quem não é owner
 * (`403`) ou não é membro (`404`).
 */
export async function updateWorkspace(
  tx: Tx,
  ws: { id: string; role: Role },
  input: UpdateWorkspaceInput,
): Promise<WorkspaceMembershipBody> {
  const row = await renameWorkspace(tx, ws.id, input.name);
  // Só acontece numa corrida com a remoção do workspace; o RLS esconde a linha.
  if (!row) throw new ApiError(404, 'WORKSPACE_NOT_FOUND');
  return { id: row.id, name: row.name, currency: row.currency, role: ws.role };
}
