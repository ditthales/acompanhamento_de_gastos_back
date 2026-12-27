// Regras de negócio. Recebe o `tx` da transação e chama o repositório.
import type { Tx } from '../../db/tx.js';
import { ApiError, businessRule } from '../../lib/errors.js';
import type { Role } from '../../plugins/workspace.js';
import { revokeWorkspaceGrants } from '../agents/service.js';
import { listCurrentUserWorkspaces } from '../me/repository.js';
import {
  archiveWorkspace as archiveWorkspaceRow,
  findWorkspaceDetail,
  insertWorkspace,
  isArchived,
  lockActiveWorkspaces,
  updateWorkspaceRow,
} from './repository.js';
import type { WorkspaceMembershipBody } from '../me/schemas.js';
import type {
  CreateWorkspaceInput,
  ListWorkspacesInput,
  UpdateWorkspaceInput,
  WorkspaceDetailBody,
  WorkspaceListBody,
} from './schemas.js';

/** Espaços ativos de que uma pessoa pode ser owner. */
export const MAX_ACTIVE_WORKSPACES = 10;

/**
 * `GET /v1/workspaces` (BE-020): mesma lista de `GET /v1/me` (BE-015), com o papel do usuário em
 * cada workspace. Com `include_archived`, traz também os arquivados.
 */
export async function listWorkspaces(
  tx: Tx,
  query: ListWorkspacesInput,
): Promise<WorkspaceListBody> {
  return { items: await listCurrentUserWorkspaces(tx, query.include_archived) };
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
    archived_at: row.archived_at?.toISOString() ?? null,
    accounts_count: row.accounts_count,
    people_count: row.people_count,
    cycles_count: row.cycles_count,
    open_cycle_id: row.open_cycle_id,
    self_person_name: row.self_person_name,
  };
}

/** Já com 10 espaços ativos de que é owner: `422`. Os de que só participa não contam. */
async function assertRoomForWorkspace(tx: Tx): Promise<void> {
  if ((await lockActiveWorkspaces(tx)).owned >= MAX_ACTIVE_WORKSPACES) {
    throw businessRule('too_many_workspaces', { limit: MAX_ACTIVE_WORKSPACES });
  }
}

/** `POST /v1/workspaces` (BE-180): cria com a pessoa "eu" e as categorias padrão, como no cadastro. */
export async function createWorkspace(
  tx: Tx,
  input: CreateWorkspaceInput,
): Promise<WorkspaceDetailBody> {
  await assertRoomForWorkspace(tx);
  const id = await insertWorkspace(tx, input.id, input.name);
  return getWorkspace(tx, { id, role: 'owner' });
}

/**
 * `PATCH {ws}` (BE-022, BE-180): renomeia e, com `archived: false`, restaura. O `withWorkspace` já barrou
 * quem não é owner (`403`) ou não é membro (`404`). Arquivado, só muda se for restaurado junto.
 */
export async function updateWorkspace(
  tx: Tx,
  ws: { id: string; role: Role },
  input: UpdateWorkspaceInput,
): Promise<WorkspaceMembershipBody> {
  if (await isArchived(tx, ws.id)) {
    if (input.archived !== false) throw new ApiError(409, 'WORKSPACE_ARCHIVED');
    await assertRoomForWorkspace(tx);
  }
  const row = await updateWorkspaceRow(tx, ws.id, {
    name: input.name,
    restore: input.archived === false,
  });
  // Só acontece numa corrida com a remoção do workspace; o RLS esconde a linha.
  if (!row) throw new ApiError(404, 'WORKSPACE_NOT_FOUND');
  return { ...row, role: ws.role, archived_at: row.archived_at?.toISOString() ?? null };
}

/**
 * `DELETE {ws}` (BE-180): arquiva o espaço e revoga os acessos de agentes. Já arquivado, nada muda. O único
 * espaço ativo de quem pede: `409 LAST_WORKSPACE`.
 */
export async function archiveWorkspace(tx: Tx, workspaceId: string): Promise<void> {
  const { total } = await lockActiveWorkspaces(tx);
  if (await isArchived(tx, workspaceId)) return;
  if (total <= 1) throw new ApiError(409, 'LAST_WORKSPACE');
  await archiveWorkspaceRow(tx, workspaceId);
  await revokeWorkspaceGrants(tx, workspaceId);
}
