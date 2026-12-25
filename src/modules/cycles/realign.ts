// Vencimentos dos lançamentos gerados num ciclo cujas datas mudaram (BE-156).
import type { Tx } from '../../db/tx.js';
import { dayInCycle, type IsoDate } from '../../lib/dates.js';

interface CycleDates {
  start_date: IsoDate;
  end_date: IsoDate;
}

interface GeneratedRow {
  id: string;
  occurred_on: IsoDate;
  due_date: IsoDate | null;
  /** Dia do vencimento: o do recorrente ou, na parcela, o do plano ou o da conta. `null` no cartão ou sem dia. */
  day: number | null;
  /** Primeira parcela lançada na data da compra: essa data não acompanha o ciclo. */
  on_purchase_date: boolean;
  /** Vencimento ajustado pelo usuário (BE-158): fica. */
  custom_dates: boolean;
}

/** Lançamentos pendentes do ciclo que vieram de recorrente ou de parcelamento. */
async function listPendingGenerated(
  tx: Tx,
  workspaceId: string,
  cycleId: string,
): Promise<GeneratedRow[]> {
  const { rows } = await tx.query<GeneratedRow>(
    `SELECT t.id, t.occurred_on, t.due_date, t.custom_dates,
            CASE WHEN a.kind = 'credit_card' THEN NULL
                 WHEN t.recurring_template_id IS NOT NULL THEN r.day_of_month
                 ELSE COALESCE(p.due_day, a.due_day) END AS day,
            COALESCE(t.installment_number = 1 AND t.occurred_on = p.purchase_date, false)
              AS on_purchase_date
       FROM transactions t
       LEFT JOIN accounts a ON a.workspace_id = t.workspace_id AND a.id = t.account_id
       LEFT JOIN recurring_templates r
              ON r.workspace_id = t.workspace_id AND r.id = t.recurring_template_id
       LEFT JOIN installment_plans p
              ON p.workspace_id = t.workspace_id AND p.id = t.installment_plan_id
       LEFT JOIN account_statements st
              ON a.kind = 'credit_card' AND st.account_id = t.account_id AND st.cycle_id = t.cycle_id
      WHERE t.workspace_id = $1 AND t.cycle_id = $2 AND t.deleted_at IS NULL
        AND t.settled_at IS NULL AND st.settled_at IS NULL
        AND (t.recurring_template_id IS NOT NULL OR t.installment_plan_id IS NOT NULL)
      ORDER BY t.id
        FOR UPDATE OF t`,
    [workspaceId, cycleId],
  );
  return rows;
}

/**
 * Dá aos lançamentos gerados e pendentes as datas que teriam se o ciclo já tivesse nascido com o
 * período novo. Data diferente da que o período antigo geraria foi editada pelo usuário, e fica.
 * Devolve quantos mudaram de **vencimento**.
 */
export async function realignDueDates(
  tx: Tx,
  workspaceId: string,
  cycleId: string,
  before: CycleDates,
  after: CycleDates,
): Promise<number> {
  let changed = 0;
  for (const t of await listPendingGenerated(tx, workspaceId, cycleId)) {
    const oldDue = t.day == null ? null : dayInCycle(before, t.day);
    const newDue = t.day == null ? null : dayInCycle(after, t.day);
    const due = !t.custom_dates && t.due_date === oldDue ? newDue : t.due_date;
    // A geração põe a data no vencimento ou, sem ele, no início do ciclo; na parcela, sempre no início.
    let occurred = t.occurred_on;
    // No recorrente com vencimento ajustado, a data acompanhou o ajuste e fica também.
    const adjusted = t.custom_dates && t.occurred_on === t.due_date;
    if (!t.on_purchase_date && !adjusted) {
      if (oldDue != null && t.due_date === oldDue && t.occurred_on === oldDue) occurred = newDue!;
      else if (t.occurred_on === before.start_date) occurred = after.start_date;
    }

    if (due === t.due_date && occurred === t.occurred_on) continue;
    await tx.query(
      'UPDATE transactions SET due_date = $3, occurred_on = $4 WHERE workspace_id = $1 AND id = $2',
      [workspaceId, t.id, due, occurred],
    );
    if (due !== t.due_date) changed++;
  }
  return changed;
}
