// Excluir ciclo planejado (BE-179, D-028): a prévia do que não volta e a exclusão.
import type { Tx } from '../../db/tx.js';
import { businessRule, notFound } from '../../lib/errors.js';
import { lockCycleTransitions, redirectCarriedInto } from './carryover.js';
import { countDeletion, deleteCycleRows, findCycleForUpdate } from './repository.js';
import type { CycleDeletionPreviewBody } from './schemas.js';

/**
 * Trava o ciclo e confere que dá para excluir. O `FOR UPDATE` espera as escritas em andamento nele
 * (`assertCycleWritable` usa `FOR SHARE`). Não existe: `404`; atual ou fechado: `422 not_planned`.
 */
async function lockPlanned(tx: Tx, workspaceId: string, cycleId: string): Promise<void> {
  await lockCycleTransitions(tx, workspaceId);
  const cycle = await findCycleForUpdate(tx, workspaceId, cycleId);
  if (!cycle) throw notFound();
  if (cycle.status !== 'planned') throw businessRule('not_planned');
}

/**
 * `GET {ws}/cycles/{id}/deletion-preview`: o que o usuário fez no ciclo e some com ele, para a tela
 * avisar. Nada disso impede a exclusão. O que é automático não conta: volta se o ciclo for recriado.
 */
export async function previewCycleDeletion(
  tx: Tx,
  workspaceId: string,
  cycleId: string,
): Promise<CycleDeletionPreviewBody> {
  await lockPlanned(tx, workspaceId, cycleId);
  return countDeletion(tx, workspaceId, cycleId);
}

/**
 * `DELETE {ws}/cycles/{id}`: apaga o ciclo e tudo o que está nele, sem desfazer. O que tinha vindo de
 * ciclos fechados não se perde: segue para o próximo ciclo não fechado ou volta para a origem.
 */
export async function deleteCycle(tx: Tx, workspaceId: string, cycleId: string): Promise<void> {
  await lockPlanned(tx, workspaceId, cycleId);
  await redirectCarriedInto(tx, workspaceId, cycleId);
  await deleteCycleRows(tx, workspaceId, cycleId);
}
