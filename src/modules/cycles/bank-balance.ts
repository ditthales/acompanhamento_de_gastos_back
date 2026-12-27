// Saldo no banco do ciclo atual (BE-194, D-034): quanto há na conta, informado pelo usuário. Marcar um
// item como pago ou recebido move o saldo sozinho, porque ele é calculado na leitura:
//   saldo de agora = informado + (entrou − saiu agora) − (entrou − saiu quando foi informado).
import type { Tx } from '../../db/tx.js';
import { ApiError, businessRule, notFound } from '../../lib/errors.js';
import {
  clearBankBalance,
  findBankBalance,
  findCycleForUpdate,
  findLastClosedCycle,
  saveBankBalance,
} from './repository.js';
import type { CycleSummaryBody } from './schemas.js';
import { getCycleSummary } from './service.js';

/**
 * Trava o ciclo e confere que é o atual. O `FOR UPDATE` espera os pagamentos em andamento nele
 * (`assertCycleWritable` usa `FOR SHARE`), para o que já foi pago não mudar no meio.
 */
async function lockOpen(tx: Tx, workspaceId: string, cycleId: string): Promise<void> {
  const cycle = await findCycleForUpdate(tx, workspaceId, cycleId);
  if (!cycle) throw notFound();
  if (cycle.status === 'closed') throw new ApiError(409, 'CYCLE_CLOSED');
  if (cycle.status !== 'open') throw businessRule('not_open');
}

/** `PUT {ws}/cycles/{id}/bank-balance`: informa ou corrige o saldo. Devolve o resumo do ciclo. */
export async function putBankBalance(
  tx: Tx,
  workspaceId: string,
  cycleId: string,
  cents: number,
): Promise<CycleSummaryBody> {
  await lockOpen(tx, workspaceId, cycleId);
  await saveBankBalance(tx, workspaceId, cycleId, cents);
  return getCycleSummary(tx, workspaceId, cycleId);
}

/**
 * `POST {ws}/cycles/{id}/bank-balance/adjust`: soma (positivo) ou tira (negativo) do saldo de agora.
 * Sem saldo informado: `422 no_bank_balance`.
 */
export async function adjustBankBalance(
  tx: Tx,
  workspaceId: string,
  cycleId: string,
  delta: number,
): Promise<CycleSummaryBody> {
  await lockOpen(tx, workspaceId, cycleId);
  const current = await findBankBalance(tx, workspaceId, cycleId);
  if (current === null) throw businessRule('no_bank_balance');
  await saveBankBalance(tx, workspaceId, cycleId, current + delta);
  return getCycleSummary(tx, workspaceId, cycleId);
}

/** `DELETE {ws}/cycles/{id}/bank-balance`: o ciclo deixa de contar o saldo. Sem ele, não faz nada. */
export async function deleteBankBalance(
  tx: Tx,
  workspaceId: string,
  cycleId: string,
): Promise<void> {
  await lockOpen(tx, workspaceId, cycleId);
  await clearBankBalance(tx, workspaceId, cycleId);
}

/**
 * O saldo segue para o ciclo que abre. `closedId`: o que acabou de fechar na mesma transação. Sem ele,
 * vale o último que fechou, a não ser que o ciclo já tenha o seu (foi reaberto). Chamar por último, com
 * as contas do ciclo já geradas.
 */
export async function carryBankBalance(
  tx: Tx,
  workspaceId: string,
  toId: string,
  closedId?: string,
): Promise<void> {
  let fromId = closedId;
  if (!fromId) {
    if ((await findBankBalance(tx, workspaceId, toId)) !== null) return;
    fromId = await findLastClosedCycle(tx, workspaceId);
  }
  const cents = fromId ? await findBankBalance(tx, workspaceId, fromId) : null;
  if (cents !== null) await saveBankBalance(tx, workspaceId, toId, cents);
}
