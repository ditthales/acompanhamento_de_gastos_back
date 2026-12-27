import type { Tx } from '../../db/tx.js';
import type { IsoDate } from '../../lib/dates.js';
import { getPreferences } from '../push/service.js';
import { todayForUser } from '../settlements/repository.js';
import type { DueItemsBody } from './schemas.js';

/** O que falta pagar ou receber, com data (BE-202). */
export interface DueItem {
  workspace_id: string;
  cycle_id: string;
  item_kind: 'statement' | 'transaction' | 'receivable' | 'payable';
  item_id: string;
  label: string;
  type: 'expense' | 'income';
  due_date: IsoDate;
  pending_cents: number;
}

/**
 * Itens do checklist, nos ciclos não fechados, que vencem até `until` e ainda faltam. É a única conta do
 * que está a vencer: a rota, o lembrete e o número no ícone saem daqui. Orçamento e reserva não têm data.
 */
export async function findDueItems(
  tx: Tx,
  workspaceIds: readonly string[],
  until: IsoDate,
  { includeIncome }: { includeIncome: boolean },
): Promise<DueItem[]> {
  const { rows } = await tx.query<DueItem>(
    `SELECT k.workspace_id, k.cycle_id, k.item_kind, k.item_id, k.label, k.type::text AS type,
            k.due_date, k.pending_cents::int8 AS pending_cents
       FROM cycle_checklist k
       JOIN cycles c ON c.id = k.cycle_id AND c.status <> 'closed'
      WHERE k.workspace_id = ANY ($1::uuid[])
        AND k.due_date <= $2 AND k.pending_cents > 0
        AND ($3 OR k.type = 'expense')
      ORDER BY k.due_date, k.type, k.label, k.item_id`,
    [workspaceIds, until, includeIncome],
  );
  return rows;
}

/** Vencidos e de hoje. A soma é o número no ícone. */
export const countDue = (items: readonly DueItem[], today: IsoDate) => ({
  overdue_count: items.filter((i) => i.due_date < today).length,
  today_count: items.filter((i) => i.due_date === today).length,
});

/**
 * `GET {ws}/due-items` (BE-202), com a preferência de receitas da pessoa. `until` só corta a lista: os
 * contadores são sempre os de hoje.
 */
export async function getDueItems(
  tx: Tx,
  workspaceId: string,
  userId: string,
  query: { until?: IsoDate | undefined },
): Promise<DueItemsBody> {
  const today = await todayForUser(tx);
  const until = query.until ?? today;
  const { include_income: includeIncome } = await getPreferences(tx, userId);
  const last = until > today ? until : today;
  const items = await findDueItems(tx, [workspaceId], last, { includeIncome });
  return {
    today,
    until,
    ...countDue(items, today),
    items: items.filter((i) => i.due_date <= until),
  };
}
