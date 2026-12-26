// Regras de negócio. Recebe o `tx` da transação e chama o repositório.
import type { Tx } from '../../db/tx.js';
import {
  listCyclesBetween,
  listLastCycles,
  sumByCycleAndCategory,
  sumByCycleAndType,
  type Amounts,
} from './repository.js';
import type { CompareCyclesInput, CycleComparisonBody } from './schemas.js';

const DEFAULT_LAST = 6;

/**
 * `GET {ws}/reports/cycles` (BE-161): receitas, despesas e gastos por categoria de vários ciclos, só
 * com os lançamentos deles, pagos ou não (dívidas transferidas, reservas e orçamentos ficam fora).
 */
export async function compareCycles(
  tx: Tx,
  workspaceId: string,
  query: CompareCyclesInput,
): Promise<CycleComparisonBody> {
  const cycles =
    query.from !== undefined && query.to !== undefined
      ? await listCyclesBetween(tx, workspaceId, query.from, query.to)
      : await listLastCycles(tx, workspaceId, query.last ?? DEFAULT_LAST);
  const ids = cycles.map((c) => c.id);
  const totals = await sumByCycleAndType(tx, workspaceId, ids);
  const byCategory = await sumByCycleAndCategory(tx, workspaceId, ids, query.group_by === 'parent');
  const value = (r: Amounts) => (query.share === 'mine' ? r.my_amount_cents : r.amount_cents);

  const typeTotal = (cycleId: string, type: 'expense' | 'income') => {
    const row = totals.find((t) => t.cycle_id === cycleId && t.type === type);
    return row ? value(row) : 0;
  };

  const categories = new Map<string | null, CycleComparisonBody['categories'][number]>();
  for (const row of byCategory) {
    let line = categories.get(row.category_id);
    if (!line) {
      line = {
        category_id: row.category_id,
        name: row.name ?? 'Sem categoria',
        color: row.color,
        values_cents: cycles.map(() => 0),
        total_cents: 0,
        average_cents: 0,
      };
      categories.set(row.category_id, line);
    }
    line.values_cents[ids.indexOf(row.cycle_id)] = value(row);
  }

  const started = cycles.flatMap((c, i) => (c.status === 'planned' ? [] : [i]));
  for (const line of categories.values()) {
    line.total_cents = line.values_cents.reduce((sum, v) => sum + v, 0);
    const sum = started.reduce((acc, i) => acc + line.values_cents[i]!, 0);
    line.average_cents = started.length > 0 ? Math.round(sum / started.length) : 0;
  }

  return {
    share: query.share,
    cycles: cycles.map((c) => {
      const income = typeTotal(c.id, 'income');
      const expense = typeTotal(c.id, 'expense');
      return { ...c, income_cents: income, expense_cents: expense, net_cents: income - expense };
    }),
    categories: [...categories.values()].sort(
      (a, b) => b.total_cents - a.total_cents || a.name.localeCompare(b.name, 'pt-BR'),
    ),
  };
}
