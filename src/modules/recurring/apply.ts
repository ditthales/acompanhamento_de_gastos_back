// Aplicação dos modelos recorrentes num ciclo (BE-094). É a única função que cria lançamentos de
// recorrente: abrir ciclo (BE-052) e criar modelo (BE-091) a chamam.
import type { Tx } from '../../db/tx.js';
import { dayInCycle } from '../../lib/dates.js';
import { manualSharesOf } from '../split-rules/manual-shares.js';
import { replaceShares } from '../split-rules/shares.js';
import {
  insertRecurringTransaction,
  listTemplatesToApply,
  type RecurringTxFields,
  type TemplateToApplyRow,
} from './repository.js';

export interface ApplyRecurringArgs {
  wsId: string;
  cycleId: string;
  /** Só esse modelo (BE-091). Sem ele, todos os ativos (BE-052). */
  templateId?: string | undefined;
}

/** Os campos do lançamento que o modelo gera no ciclo. */
export function recurringTransaction(
  template: TemplateToApplyRow,
  cycleId: string,
): RecurringTxFields {
  const cycle = { start_date: template.cycle_start_date, end_date: template.cycle_end_date };
  // Cartão é pago pela fatura: o item não tem vencimento próprio.
  const dueDate =
    template.day_of_month != null && template.account_kind !== 'credit_card'
      ? dayInCycle(cycle, template.day_of_month)
      : null;
  return {
    cycle_id: cycleId,
    type: template.type,
    description: template.description,
    amount_cents: template.amount_cents,
    account_id: template.account_id,
    category_id: template.category_id,
    counterparty_person_id: template.counterparty_person_id,
    split_rule_id: template.split_rule_id,
    recurring_template_id: template.id,
    occurred_on: dueDate ?? cycle.start_date,
    due_date: dueDate,
  };
}

/**
 * Cria no ciclo um lançamento para cada modelo ativo (não arquivado, mês do ciclo entre
 * `starts_on_month` e `ends_on_month`) que ainda não tem lançamento nele. Devolve quantos criou.
 *
 * - Já existe lançamento do modelo no ciclo, **mesmo excluído**: nada (o que o usuário apagou não
 *   volta). O índice `transactions_recurring_once` garante isso também em chamadas simultâneas.
 * - `due_date = dayInCycle(ciclo, day_of_month)`, nulo sem dia ou em conta cartão;
 *   `occurred_on = due_date ?? início do ciclo`; nasce pendente.
 * - Partes pela regra ou pela divisão manual do modelo (`replaceShares`, BE-045 e BE-169).
 * - Ciclo `closed` nunca é tocado.
 */
export async function applyRecurring(tx: Tx, args: ApplyRecurringArgs): Promise<number> {
  const templates = await listTemplatesToApply(tx, args.wsId, args.cycleId, args.templateId);
  let created = 0;
  for (const template of templates) {
    const fields = recurringTransaction(template, args.cycleId);
    const id = await insertRecurringTransaction(tx, args.wsId, fields);
    if (!id) continue;
    await replaceShares(
      tx,
      args.wsId,
      id,
      fields.amount_cents,
      fields.split_rule_id,
      manualSharesOf(template.shares, template.amount_cents),
    );
    created++;
  }
  return created;
}
