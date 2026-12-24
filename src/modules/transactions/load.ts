// Montagem do objeto Lançamento (BE-070), compartilhada pelas rotas de lançamentos (BE-071 a 076).
import type { Tx } from '../../db/tx.js';
import { listShares, type TransactionRow } from './repository.js';
import type { TransactionBody } from './schemas.js';

/** Linhas de lançamento → objetos da API, com as partes buscadas numa consulta só. */
export async function loadTransactions(tx: Tx, rows: TransactionRow[]): Promise<TransactionBody[]> {
  const shares = new Map<string, TransactionBody['shares']>();
  for (const s of await listShares(
    tx,
    rows.map((r) => r.id),
  )) {
    const list = shares.get(s.transaction_id) ?? [];
    list.push({ person_id: s.person_id, person_name: s.person_name, amount_cents: s.amount_cents });
    shares.set(s.transaction_id, list);
  }
  return rows.map((r) => ({
    id: r.id,
    cycle_id: r.cycle_id,
    type: r.type,
    account_id: r.account_id,
    category_id: r.category_id,
    description: r.description,
    amount_cents: r.amount_cents,
    occurred_on: r.occurred_on,
    due_date: r.due_date,
    custom_dates: r.custom_dates,
    custom_amount: r.custom_amount,
    settled_at: r.settled_at ? r.settled_at.toISOString() : null,
    is_settled: r.is_settled,
    counterparty_person_id: r.counterparty_person_id,
    paid_by_person_id: r.paid_by_person_id,
    split_rule_id: r.split_rule_id,
    shares: shares.get(r.id) ?? [],
    my_amount_cents: r.my_amount_cents,
    installment_plan_id: r.installment_plan_id,
    installment_number: r.installment_number,
    installments_count: r.installments_count,
    recurring_template_id: r.recurring_template_id,
    notes: r.notes,
    created_by: r.created_by,
    created_at: r.created_at.toISOString(),
    updated_at: r.updated_at.toISOString(),
  }));
}
