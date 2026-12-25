// Geração e sincronização das parcelas de um parcelamento (BE-087). É a única função que cria
// lançamentos de parcela: abrir ciclo (BE-052), criar plano (BE-081) e editar plano (BE-083) a
// chamam. Cancelar plano (BE-084) faz a própria exclusão.
import type { Tx } from '../../db/tx.js';
import { dayInCycle, monthsBetween, type IsoDate } from '../../lib/dates.js';
import { manualSharesOf } from '../split-rules/manual-shares.js';
import { replaceShares } from '../split-rules/shares.js';
import { amountOf } from './amounts.js';
import {
  insertInstallment,
  listCyclesToSync,
  listInstallmentTransactions,
  listPlansToSync,
  softDeleteTransactions,
  updateInstallment,
  type CycleToSyncRow,
  type InstallmentFields,
  type InstallmentTxRow,
  type PlanToSyncRow,
} from './repository.js';

export interface SyncResult {
  /** Parcelas novas. */
  created: number;
  /** Parcelas alteradas (incluindo as excluídas e recriadas porque o número mudou). */
  updated: number;
  /** Parcelas excluídas (suave) porque saíram do intervalo do plano. */
  deleted: number;
}

export interface SyncArgs {
  wsId: string;
  /** Só esse plano, em todos os ciclos que aceitam escrita (BE-081, BE-083). */
  planId?: string | undefined;
  /** Só esse ciclo, com todos os planos não cancelados (BE-052). */
  cycleId?: string | undefined;
  /** `generate` (padrão) só cria; `sync` também atualiza e exclui (BE-083). */
  mode?: 'generate' | 'sync';
  /**
   * `purchase_date` do plano antes da edição (BE-083), para reconhecer o `occurred_on` que a
   * geração tinha gravado e não confundi-lo com uma edição do usuário.
   */
  previousPurchaseDate?: IsoDate | null;
  /** As partes manuais do plano mudaram (BE-169): refaz as de todas as parcelas do escopo. */
  sharesChanged?: boolean;
}

/** Número da parcela que cai no ciclo: 1 no mês da primeira. */
export function installmentNumber(plan: { first_reference_month: IsoDate }, cycle: CycleToSyncRow) {
  return monthsBetween(cycle.reference_month, plan.first_reference_month) + 1;
}

/** Os campos que a parcela `n` do plano deve ter no ciclo. */
export function desiredInstallment(
  plan: PlanToSyncRow,
  cycle: CycleToSyncRow,
  n: number,
): InstallmentFields {
  const purchaseInCycle =
    plan.purchase_date != null &&
    plan.purchase_date >= cycle.start_date &&
    plan.purchase_date <= cycle.end_date;
  return {
    cycle_id: cycle.id,
    type: plan.type,
    account_id: plan.account_id,
    counterparty_person_id: plan.counterparty_person_id,
    category_id: plan.category_id,
    split_rule_id: plan.split_rule_id,
    description: plan.description,
    amount_cents: amountOf(plan, n),
    installment_plan_id: plan.id,
    installment_number: n,
    occurred_on: n === 1 && purchaseInCycle ? plan.purchase_date! : cycle.start_date,
    // Cartão é pago pela fatura; empréstimo, boleto e o que é com uma pessoa vencem num dia do ciclo.
    due_date:
      plan.account_kind !== 'credit_card' && plan.due_day != null
        ? dayInCycle(cycle, plan.due_day)
        : null,
    custom_dates: false,
  };
}

const differs = (cur: InstallmentTxRow, want: InstallmentFields) =>
  cur.type !== want.type ||
  cur.counterparty_person_id !== want.counterparty_person_id ||
  cur.account_id !== want.account_id ||
  cur.category_id !== want.category_id ||
  cur.split_rule_id !== want.split_rule_id ||
  cur.description !== want.description ||
  cur.amount_cents !== want.amount_cents ||
  cur.occurred_on !== want.occurred_on ||
  cur.due_date !== want.due_date ||
  cur.custom_dates !== want.custom_dates;

/**
 * Cria (e, em modo `sync`, atualiza e exclui) os lançamentos de parcela para cada par (plano não
 * cancelado, ciclo não fechado) do escopo:
 *
 * - `n = monthsBetween(ciclo, primeira) + 1`; se `1 ≤ n ≤ installments_count` e a parcela não
 *   existe no ciclo, cria; se existe e algum campo mudou, atualiza (só em `sync`).
 * - `n` fora do intervalo e a parcela existe no ciclo: exclui de forma suave (só em `sync`).
 * - Número que mudou (a primeira parcela mudou de mês): exclui e recria, para não colidir com o
 *   índice único `(plano, número)`. Conta como `updated`.
 *
 * Idempotente (o índice `transactions_installment_once` também barra duplicata) e nunca toca
 * ciclo `closed`. O `occurred_on` e o vencimento (BE-158) que o usuário editou são preservados. As partes vêm da regra
 * ou da divisão manual do plano (`replaceShares`, BE-045 e BE-169).
 */
export async function syncInstallments(tx: Tx, args: SyncArgs): Promise<SyncResult> {
  const { wsId } = args;
  const mode = args.mode ?? 'generate';
  const result: SyncResult = { created: 0, updated: 0, deleted: 0 };

  const plans = await listPlansToSync(tx, wsId, args.planId);
  const cycles = await listCyclesToSync(tx, wsId, args.cycleId);
  if (plans.length === 0 || cycles.length === 0) return result;

  const existing = new Map<string, InstallmentTxRow>();
  for (const row of await listInstallmentTransactions(
    tx,
    wsId,
    plans.map((p) => p.id),
    cycles.map((c) => c.id),
  )) {
    const key = `${row.installment_plan_id}:${row.cycle_id}`;
    if (!existing.has(key)) existing.set(key, row);
  }

  const toDelete: string[] = [];
  const toInsert: { fields: InstallmentFields; plan: PlanToSyncRow; recreated: boolean }[] = [];
  const toUpdate: { id: string; fields: InstallmentFields; plan: PlanToSyncRow }[] = [];

  for (const plan of plans) {
    // `occurred_on` que a geração poderia ter gravado; outro valor é edição do usuário.
    const generated = (cycle: CycleToSyncRow, value: IsoDate) =>
      value === cycle.start_date ||
      value === plan.purchase_date ||
      (args.previousPurchaseDate != null && value === args.previousPurchaseDate);

    for (const cycle of cycles) {
      const n = installmentNumber(plan, cycle);
      const inRange = n >= 1 && n <= plan.installments_count;
      const cur = existing.get(`${plan.id}:${cycle.id}`);

      if (!cur) {
        if (inRange)
          toInsert.push({ fields: desiredInstallment(plan, cycle, n), plan, recreated: false });
        continue;
      }
      if (mode !== 'sync') continue;
      if (!inRange) {
        toDelete.push(cur.id);
        result.deleted++;
        continue;
      }
      const want = desiredInstallment(plan, cycle, n);
      if (!generated(cycle, cur.occurred_on)) want.occurred_on = cur.occurred_on;
      // Ajuste do usuário; no cartão não há vencimento próprio.
      if (cur.custom_dates && plan.account_kind !== 'credit_card') {
        want.due_date = cur.due_date;
        want.custom_dates = true;
      }
      if (cur.installment_number !== n) {
        toDelete.push(cur.id);
        toInsert.push({ fields: want, plan, recreated: true });
      } else if (args.sharesChanged || differs(cur, want)) {
        toUpdate.push({ id: cur.id, fields: want, plan });
      }
    }
  }

  const replacePlanShares = (id: string, fields: InstallmentFields, plan: PlanToSyncRow) =>
    replaceShares(
      tx,
      wsId,
      id,
      fields.amount_cents,
      plan.split_rule_id,
      manualSharesOf(plan.shares, plan.installment_amount_cents, fields.amount_cents),
    );

  // Exclui antes de inserir: um número liberado aqui pode ser o de uma parcela recriada abaixo.
  await softDeleteTransactions(tx, wsId, toDelete);

  for (const { fields, plan, recreated } of toInsert) {
    const id = await insertInstallment(tx, wsId, fields);
    if (!id) continue;
    await replacePlanShares(id, fields, plan);
    if (recreated) result.updated++;
    else result.created++;
  }

  for (const { id, fields, plan } of toUpdate) {
    await updateInstallment(tx, wsId, id, fields);
    await replacePlanShares(id, fields, plan);
    result.updated++;
  }

  return result;
}
