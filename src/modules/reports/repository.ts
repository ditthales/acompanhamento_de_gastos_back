// Só SQL. Funções pequenas, nomeadas pelo que fazem.
import type { Tx } from '../../db/tx.js';
import type { IsoDate } from '../../lib/dates.js';

export interface ComparedCycleRow {
  id: string;
  label: string;
  reference_month: IsoDate;
  status: 'planned' | 'open' | 'closed';
}

const COLUMNS = 'id, label, reference_month, status::text AS status';

/** Os ciclos com mês de referência entre `from` e `to`, do mais antigo para o mais novo. */
export async function listCyclesBetween(
  tx: Tx,
  workspaceId: string,
  from: IsoDate,
  to: IsoDate,
): Promise<ComparedCycleRow[]> {
  const { rows } = await tx.query<ComparedCycleRow>(
    `SELECT ${COLUMNS} FROM cycles
      WHERE workspace_id = $1 AND reference_month BETWEEN $2 AND $3
      ORDER BY reference_month`,
    [workspaceId, from, to],
  );
  return rows;
}

/** Os `count` últimos ciclos não planejados, do mais antigo para o mais novo. */
export async function listLastCycles(
  tx: Tx,
  workspaceId: string,
  count: number,
): Promise<ComparedCycleRow[]> {
  const { rows } = await tx.query<ComparedCycleRow>(
    `SELECT ${COLUMNS} FROM cycles
      WHERE workspace_id = $1 AND status <> 'planned'
      ORDER BY reference_month DESC LIMIT $2`,
    [workspaceId, count],
  );
  return rows.reverse();
}

export interface Amounts {
  amount_cents: number;
  my_amount_cents: number;
}

/** Receitas e despesas lançadas em cada ciclo. */
export async function sumByCycleAndType(
  tx: Tx,
  workspaceId: string,
  cycleIds: string[],
): Promise<(Amounts & { cycle_id: string; type: 'expense' | 'income' })[]> {
  const { rows } = await tx.query<Amounts & { cycle_id: string; type: 'expense' | 'income' }>(
    `SELECT cycle_id, type::text AS type, SUM(amount_cents)::int8 AS amount_cents,
            SUM(my_amount_cents)::int8 AS my_amount_cents
       FROM transactions_effective
      WHERE workspace_id = $1 AND cycle_id = ANY($2::uuid[])
      GROUP BY cycle_id, type`,
    [workspaceId, cycleIds],
  );
  return rows;
}

export interface CategoryCycleRow extends Amounts {
  cycle_id: string;
  category_id: string | null;
  name: string | null;
  color: string | null;
}

/**
 * Despesas por categoria em cada ciclo, da mesma view de `category-totals` (BE-060). Com `byParent`,
 * subcategorias somam na categoria-pai. Subcategoria sem cor herda a do pai.
 */
export async function sumByCycleAndCategory(
  tx: Tx,
  workspaceId: string,
  cycleIds: string[],
  byParent: boolean,
): Promise<CategoryCycleRow[]> {
  const { rows } = await tx.query<CategoryCycleRow>(
    `SELECT t.cycle_id, g.id AS category_id, g.name, COALESCE(g.color, p.color) AS color,
            SUM(t.amount_cents)::int8 AS amount_cents,
            SUM(t.my_amount_cents)::int8 AS my_amount_cents
       FROM cycle_category_totals t
       LEFT JOIN categories c ON c.id = t.category_id
       LEFT JOIN categories g ON g.id = CASE WHEN $3 THEN COALESCE(c.parent_id, c.id) ELSE c.id END
       LEFT JOIN categories p ON p.id = g.parent_id
      WHERE t.workspace_id = $1 AND t.cycle_id = ANY($2::uuid[])
      GROUP BY t.cycle_id, g.id, g.name, g.color, p.color`,
    [workspaceId, cycleIds, byParent],
  );
  return rows;
}
