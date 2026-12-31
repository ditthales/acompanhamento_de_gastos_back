// Só SQL. Funções pequenas, nomeadas pelo que fazem.
// BE-031 criou o mínimo que a criação de cartão precisa (`listWritableCycles`, `insertStatement`)
// e BE-033 o que a edição precisa (`listRecalculableStatements`, `updateStatementDates`,
// `deleteWritableStatements`) e BE-034 o que o arquivamento precisa (`currentReferenceMonth`,
// `deleteEmptyPlannedStatements`);
// o módulo de ciclos (M4, BE-050 em diante) completa o resto.
import { buildPatch } from '../../db/patch.js';
import type { Tx } from '../../db/tx.js';
import type { IsoDate, StatementDates } from '../../lib/dates.js';
import type { CycleStatusValue, StatementStatusValue } from './schemas.js';

/** Linha de `cycles` como a API devolve (BE-050 em diante). */
export interface CycleRow {
  id: string;
  label: string;
  reference_month: IsoDate;
  start_date: IsoDate;
  end_date: IsoDate;
  status: CycleStatusValue;
  notes: string | null;
  created_at: Date;
  closed_at: Date | null;
}

/** Colunas de `CycleRow`, para reusar nos `SELECT`/`RETURNING` do módulo. */
export const CYCLE_COLUMNS =
  'id, label, reference_month, start_date, end_date, status, notes, created_at, closed_at';

/**
 * Ciclos do workspace, mais novo primeiro (BE-050). `statuses` vazio ou ausente = todos; `from` e
 * `to` limitam o `reference_month` (inclusive).
 */
export async function listCycles(
  tx: Tx,
  workspaceId: string,
  filter: {
    status?: CycleStatusValue[] | undefined;
    from?: IsoDate | undefined;
    to?: IsoDate | undefined;
    limit: number;
  },
): Promise<CycleRow[]> {
  const { rows } = await tx.query<CycleRow>(
    `SELECT ${CYCLE_COLUMNS}
       FROM cycles
      WHERE workspace_id = $1
        AND ($2::cycle_status[] IS NULL OR status = ANY($2::cycle_status[]))
        AND ($3::date IS NULL OR reference_month >= $3::date)
        AND ($4::date IS NULL OR reference_month <= $4::date)
      ORDER BY reference_month DESC
      LIMIT $5`,
    [
      workspaceId,
      filter.status?.length ? filter.status : null,
      filter.from ?? null,
      filter.to ?? null,
      filter.limit,
    ],
  );
  return rows;
}

/** O que as regras de fatura precisam de um ciclo. */
export interface CycleDatesRow {
  id: string;
  start_date: IsoDate;
  end_date: IsoDate;
}

/** Ciclo com os vizinhos pelo `reference_month` (BE-053). */
export interface CycleWithNeighborsRow extends CycleRow {
  previous_id: string | null;
  next_id: string | null;
}

/**
 * Um ciclo do workspace com o anterior e o seguinte pelo `reference_month` (BE-053). `undefined`
 * se não existe no workspace (ou o RLS o esconde).
 */
export async function findCycleWithNeighbors(
  tx: Tx,
  workspaceId: string,
  cycleId: string,
): Promise<CycleWithNeighborsRow | undefined> {
  const { rows } = await tx.query<CycleWithNeighborsRow>(
    `SELECT c.id, c.label, c.reference_month, c.start_date, c.end_date, c.status, c.notes,
            c.created_at, c.closed_at,
            (SELECT p.id FROM cycles p
              WHERE p.workspace_id = c.workspace_id AND p.reference_month < c.reference_month
              ORDER BY p.reference_month DESC LIMIT 1) AS previous_id,
            (SELECT n.id FROM cycles n
              WHERE n.workspace_id = c.workspace_id AND n.reference_month > c.reference_month
              ORDER BY n.reference_month ASC LIMIT 1) AS next_id
       FROM cycles c
      WHERE c.workspace_id = $1 AND c.id = $2`,
    [workspaceId, cycleId],
  );
  return rows[0];
}

/** O ciclo `open` do workspace, travado até o fim da transação (BE-052). */
export async function findOpenCycleForUpdate(
  tx: Tx,
  workspaceId: string,
): Promise<CycleRow | undefined> {
  const { rows } = await tx.query<CycleRow>(
    `SELECT ${CYCLE_COLUMNS} FROM cycles WHERE workspace_id = $1 AND status = 'open' FOR UPDATE`,
    [workspaceId],
  );
  return rows[0];
}

/** Fecha o ciclo: `status = closed` e `closed_at = now()`. Devolve a linha atualizada. */
export async function closeCycle(tx: Tx, workspaceId: string, cycleId: string): Promise<CycleRow> {
  const { rows } = await tx.query<CycleRow>(
    `UPDATE cycles SET status = 'closed', closed_at = now() WHERE workspace_id = $1 AND id = $2
     RETURNING ${CYCLE_COLUMNS}`,
    [workspaceId, cycleId],
  );
  return rows[0]!;
}

/** Reabre o ciclo (BE-057): volta a `planned`, com `closed_at = null`. Devolve a linha atualizada. */
export async function reopenCycle(tx: Tx, workspaceId: string, cycleId: string): Promise<CycleRow> {
  const { rows } = await tx.query<CycleRow>(
    `UPDATE cycles SET status = 'planned', closed_at = NULL WHERE workspace_id = $1 AND id = $2
     RETURNING ${CYCLE_COLUMNS}`,
    [workspaceId, cycleId],
  );
  return rows[0]!;
}

/** O que já entrou menos o que já saiu no ciclo `c`. */
const SETTLED = `COALESCE((SELECT s.net_cents FROM cycle_settled s
                            WHERE s.workspace_id = c.workspace_id AND s.cycle_id = c.id), 0)`;

/** Saldo de agora do ciclo `c`; `NULL` se não foi informado (e aí a view nem é lida). */
const BANK_BALANCE = `CASE WHEN c.bank_balance_cents IS NOT NULL
  THEN c.bank_balance_cents + ${SETTLED} - c.bank_balance_settled_cents END`;

/** Saldo no banco de agora (BE-194); `null` se não foi informado. */
export async function findBankBalance(
  tx: Tx,
  workspaceId: string,
  cycleId: string,
): Promise<number | null> {
  const { rows } = await tx.query<{ cents: number | null }>(
    `SELECT (${BANK_BALANCE})::int8 AS cents FROM cycles c WHERE workspace_id = $1 AND id = $2`,
    [workspaceId, cycleId],
  );
  return rows[0]?.cents ?? null;
}

/** Grava o saldo de agora, com o que já foi pago até aqui: isso não é descontado de novo. */
export async function saveBankBalance(
  tx: Tx,
  workspaceId: string,
  cycleId: string,
  cents: number,
): Promise<void> {
  await tx.query(
    `UPDATE cycles c SET bank_balance_cents = $3, bank_balance_settled_cents = ${SETTLED}
      WHERE workspace_id = $1 AND id = $2`,
    [workspaceId, cycleId, cents],
  );
}

/** O ciclo deixa de ter saldo no banco (BE-194). */
export async function clearBankBalance(
  tx: Tx,
  workspaceId: string,
  cycleId: string,
): Promise<void> {
  await tx.query(
    `UPDATE cycles SET bank_balance_cents = NULL, bank_balance_settled_cents = NULL
      WHERE workspace_id = $1 AND id = $2`,
    [workspaceId, cycleId],
  );
}

/** O último ciclo que fechou, se houver (BE-194). */
export async function findLastClosedCycle(
  tx: Tx,
  workspaceId: string,
): Promise<string | undefined> {
  const { rows } = await tx.query<{ id: string }>(
    `SELECT id FROM cycles WHERE workspace_id = $1 AND status = 'closed'
      ORDER BY closed_at DESC, reference_month DESC LIMIT 1`,
    [workspaceId],
  );
  return rows[0]?.id;
}

/** Totais do Resumo do mês (BE-058), já com `NULL` → 0. */
export interface CycleSummaryRow {
  /** Saldo no banco (BE-194), já somado no projetado; `null` se não foi informado. */
  bank_balance_cents: number | null;
  pending_income_cents: number;
  pending_expense_cents: number;
  projected_balance_cents: number;
  total_income_cents: number;
  total_expense_cents: number;
  deferred_income_cents: number;
  budget_reserved_cents: number;
  pending_count: number;
  items_count: number;
}

/**
 * Resumo de cada ciclo (BE-058) a partir das views `cycle_summary` e `cycle_checklist`, em qualquer
 * ordem. Ciclo que não existe no workspace fica de fora (as views não o distinguem de um ciclo vazio).
 */
export async function findCycleSummaries(
  tx: Tx,
  workspaceId: string,
  cycleIds: string[],
): Promise<(CycleSummaryRow & { cycle_id: string })[]> {
  // Com igualdade, o Postgres filtra o ciclo já dentro das views; com `ANY`, calcula todos antes
  const wanted = cycleIds.length === 1 ? 'c.id = ($2::uuid[])[1]' : 'c.id = ANY($2::uuid[])';
  const { rows } = await tx.query<CycleSummaryRow & { cycle_id: string }>(
    `SELECT c.id AS cycle_id,
            COALESCE(s.pending_income_cents, 0)::int8    AS pending_income_cents,
            COALESCE(s.pending_expense_cents, 0)::int8   AS pending_expense_cents,
            b.bank_balance_cents,
            (COALESCE(s.projected_balance_cents, 0) + COALESCE(b.bank_balance_cents, 0))::int8
              AS projected_balance_cents,
            k.income_cents - d.deferred_income_cents AS total_income_cents, k.total_expense_cents,
            d.deferred_income_cents, k.budget_reserved_cents, k.pending_count, k.items_count
       FROM cycles c
       LEFT JOIN cycle_summary s ON s.workspace_id = c.workspace_id AND s.cycle_id = c.id
       CROSS JOIN LATERAL (
         SELECT COALESCE(SUM(amount_cents) FILTER (WHERE type = 'income'), 0)::int8  AS income_cents,
                COALESCE(SUM(amount_cents) FILTER (WHERE type = 'expense'), 0)::int8 AS total_expense_cents,
                COALESCE(SUM(amount_cents) FILTER (WHERE item_kind = 'budget'), 0)::int8 AS budget_reserved_cents,
                (count(*) FILTER (WHERE NOT is_settled))::int                         AS pending_count,
                count(*)::int                                                         AS items_count
           FROM cycle_checklist
          WHERE workspace_id = c.workspace_id AND cycle_id = c.id
       ) k
       -- O item da pessoa vale tudo o que ela deve; o que passa do combinado é receita do próximo ciclo
       CROSS JOIN LATERAL (
         SELECT COALESCE(SUM(deferred_cents), 0)::int8 AS deferred_income_cents
           FROM person_cycle_expected
          WHERE workspace_id = c.workspace_id AND cycle_id = c.id
       ) d
       CROSS JOIN LATERAL (SELECT (${BANK_BALANCE})::int8 AS bank_balance_cents) b
      WHERE c.workspace_id = $1 AND ${wanted}`,
    [workspaceId, cycleIds],
  );
  return rows;
}

/** Total de despesas de uma categoria no ciclo (BE-060). `category_id = null`: sem categoria. */
export interface CategoryTotalRow {
  category_id: string | null;
  code: string | null;
  name: string | null;
  color: string | null;
  amount_cents: number;
  my_amount_cents: number;
}

/**
 * Totais de despesas por categoria no ciclo (BE-060), da view `cycle_category_totals`. Com
 * `byParent`, subcategorias somam na categoria-pai. Subcategoria sem cor herda a do pai (BE-035).
 */
export async function listCategoryTotals(
  tx: Tx,
  workspaceId: string,
  cycleId: string,
  byParent: boolean,
): Promise<CategoryTotalRow[]> {
  const { rows } = await tx.query<CategoryTotalRow>(
    byParent
      ? `SELECT g.id AS category_id, g.code, g.name, g.color,
                SUM(t.amount_cents)::int8 AS amount_cents,
                SUM(t.my_amount_cents)::int8 AS my_amount_cents
           FROM cycle_category_totals t
           LEFT JOIN categories c ON c.id = t.category_id
           LEFT JOIN categories g ON g.id = COALESCE(c.parent_id, c.id)
          WHERE t.workspace_id = $1 AND t.cycle_id = $2
          GROUP BY g.id, g.code, g.name, g.color`
      : `SELECT c.id AS category_id, c.code, c.name, COALESCE(c.color, p.color) AS color,
                t.amount_cents::int8 AS amount_cents, t.my_amount_cents::int8 AS my_amount_cents
           FROM cycle_category_totals t
           LEFT JOIN categories c ON c.id = t.category_id
           LEFT JOIN categories p ON p.id = c.parent_id
          WHERE t.workspace_id = $1 AND t.cycle_id = $2`,
    [workspaceId, cycleId],
  );
  return rows;
}

/** O que separa as despesas lançadas no ciclo do total de despesas do resumo (BE-191). */
export interface ExpenseAdjustmentsRow {
  people_cents: number;
  statement_carried_in_cents: number;
  /** Valor real menos projetado das faturas fechadas (BE-197). */
  statement_adjustments_cents: number;
  goal_contributions_cents: number;
  budget_reserved_cents: number;
}

/**
 * As parcelas entre o total por categoria e o total de despesas do resumo (BE-191), cada uma da sua
 * fonte. Nas pessoas, sai o que foi lançado (despesa com a pessoa ou paga por ela) e entra o item a
 * pagar do checklist, que já é um saldo só (D-020).
 */
export async function findExpenseAdjustments(
  tx: Tx,
  workspaceId: string,
  cycleId: string,
): Promise<ExpenseAdjustmentsRow> {
  const { rows } = await tx.query<ExpenseAdjustmentsRow>(
    `SELECT (k.payable_cents - pe.entries_cents - pb.paid_by_cents)::int8 AS people_cents,
            st.statement_carried_in_cents, st.statement_adjustments_cents,
            k.goal_contributions_cents, k.budget_reserved_cents
       FROM (
         SELECT COALESCE(SUM(amount_cents) FILTER (WHERE item_kind = 'payable'), 0) AS payable_cents,
                COALESCE(SUM(amount_cents) FILTER (WHERE item_kind = 'goal_contribution'), 0)::int8
                  AS goal_contributions_cents,
                COALESCE(SUM(amount_cents) FILTER (WHERE item_kind = 'budget'), 0)::int8
                  AS budget_reserved_cents
           FROM cycle_checklist
          WHERE workspace_id = $1 AND cycle_id = $2
       ) k
       CROSS JOIN (
         SELECT COALESCE(SUM(amount_cents), 0) AS entries_cents
           FROM person_entries
          WHERE workspace_id = $1 AND cycle_id = $2 AND type = 'expense'
       ) pe
       CROSS JOIN (
         SELECT COALESCE(SUM(amount_cents), 0) AS paid_by_cents
           FROM transactions
          WHERE workspace_id = $1 AND cycle_id = $2 AND type = 'expense'
            AND paid_by_person_id IS NOT NULL AND deleted_at IS NULL
       ) pb
       CROSS JOIN (
         SELECT COALESCE(SUM(carried_in_cents), 0)::int8 AS statement_carried_in_cents,
                COALESCE(SUM(amount_cents - projected_cents), 0)::int8 AS statement_adjustments_cents
           FROM statement_totals
          WHERE workspace_id = $1 AND cycle_id = $2
       ) st`,
    [workspaceId, cycleId],
  );
  return rows[0]!;
}

/** Item do checklist do ciclo (BE-059), já com os campos extras de cada `item_kind`. */
export interface ChecklistItemRow extends Omit<PendingItemRow, 'item_kind'> {
  item_kind:
    | 'statement'
    | 'transaction'
    | 'receivable'
    | 'payable'
    | 'goal_contribution'
    | 'goal_withdrawal'
    | 'budget';
  is_settled: boolean;
  account_id: string | null;
  /** Data ajustada neste ciclo (BE-157, BE-158). */
  custom_dates: boolean;
  /** Valor de um recorrente ajustado neste ciclo (BE-173). */
  custom_amount: boolean;
  recurring_template_id: string | null;
  installment_plan_id: string | null;
  settled_amount_cents: number | null;
  statement_status: StatementStatusValue | null;
  closed_on: IsoDate | null;
  projected_cents: number | null;
  category_id: string | null;
  owed_cents: number | null;
  settled_cents: number | null;
  received_cents: number | null;
  agreed_cents: number | null;
  deferred_cents: number | null;
  carried_in_cents: number | null;
  carried_out_cents: number | null;
  forecast_in_cents: number | null;
  planned_cents: number | null;
  deposited_cents: number | null;
  limit_cents: number | null;
  spent_cents: number | null;
}

/**
 * Checklist do ciclo (BE-059): a view `cycle_checklist` com os filtros e, por `item_kind`, os
 * campos para marcar como pago. Os extras vêm em `LEFT JOIN`s na mesma consulta (sem N+1): fatura
 * → `statement_totals`, lançamento → `transactions`, pessoa → `person_cycle_expected`,
 * reserva → `goal_cycle_totals`, orçamento → `cycle_budgets`.
 */
export async function listChecklistItems(
  tx: Tx,
  workspaceId: string,
  cycleId: string,
  filters: { type: 'expense' | 'income' | undefined; pendingOnly: boolean },
): Promise<ChecklistItemRow[]> {
  const { rows } = await tx.query<ChecklistItemRow>(
    `SELECT k.item_kind, k.item_id, k.label, k.type::text AS type, k.due_date,
            k.amount_cents::int8 AS amount_cents, k.pending_cents::int8 AS pending_cents,
            k.is_settled,
            COALESCE(s.account_id, t.account_id) AS account_id,
            COALESCE(d.custom_dates, t.custom_dates, false) AS custom_dates,
            s.settled_amount_cents, s.status AS statement_status, s.closed_on, s.projected_cents,
            COALESCE(t.category_id, b.category_id) AS category_id, COALESCE(t.custom_amount, false) AS custom_amount, t.recurring_template_id,
            t.installment_plan_id,
            e.owed_cents::int8 AS owed_cents, e.settled_cents::int8 AS settled_cents,
            e.received_cents::int8 AS received_cents, e.deferred_cents::int8 AS deferred_cents,
            e.agreed_cents, COALESCE(s.carried_in_cents, e.carried_in_cents)::int8 AS carried_in_cents,
            s.carried_out_cents,
            e.forecast_in_cents::int8 AS forecast_in_cents,
            g.planned_cents, g.deposited_cents, b.limit_cents, b.spent_cents
       FROM cycle_checklist k
       LEFT JOIN statement_totals s ON k.item_kind = 'statement' AND s.id = k.item_id
       LEFT JOIN account_statements d ON k.item_kind = 'statement' AND d.id = k.item_id
       LEFT JOIN transactions t ON k.item_kind = 'transaction' AND t.id = k.item_id
       LEFT JOIN person_cycle_expected e
              ON k.item_kind IN ('receivable', 'payable') AND e.workspace_id = k.workspace_id
             AND e.cycle_id = k.cycle_id AND e.person_id = k.item_id
       LEFT JOIN goal_cycle_totals g
              ON k.item_kind = 'goal_contribution' AND g.workspace_id = k.workspace_id
             AND g.cycle_id = k.cycle_id AND g.goal_id = k.item_id
       LEFT JOIN cycle_budgets b
              ON k.item_kind = 'budget' AND b.workspace_id = k.workspace_id
             AND b.cycle_id = k.cycle_id AND COALESCE(b.category_id, b.cycle_id) = k.item_id
      WHERE k.workspace_id = $1 AND k.cycle_id = $2
        AND ($3::entry_type IS NULL OR k.type = $3::entry_type)
        AND (NOT $4 OR NOT k.is_settled)
      ORDER BY k.type DESC, k.is_settled, k.due_date NULLS LAST, k.label, k.item_id`,
    [workspaceId, cycleId, filters.type ?? null, filters.pendingOnly],
  );
  return rows;
}

/** Item pendente do checklist do ciclo (BE-056). */
export interface PendingItemRow {
  item_kind: 'statement' | 'transaction' | 'goal_contribution';
  item_id: string;
  label: string;
  type: 'expense' | 'income';
  due_date: IsoDate | null;
  amount_cents: number;
  /** Quanto ainda falta pagar ou receber; 0 quando quitado. */
  pending_cents: number;
}

/**
 * Itens do checklist do ciclo ainda não quitados (`NOT is_settled` na view `cycle_checklist`):
 * receitas primeiro, depois por vencimento e nome. O saldo das pessoas (BE-113) e a fatura paga em parte (BE-117)
 * não entram: passam para o ciclo seguinte e vêm em `carryovers`.
 */
export async function listPendingItems(
  tx: Tx,
  workspaceId: string,
  cycleId: string,
): Promise<PendingItemRow[]> {
  const { rows } = await tx.query<PendingItemRow>(
    `SELECT item_kind, item_id, label, type::text AS type, due_date,
            pending_cents::int8 AS amount_cents, pending_cents::int8 AS pending_cents
       FROM cycle_checklist
      WHERE workspace_id = $1 AND cycle_id = $2 AND NOT is_settled
        AND (item_kind IN ('transaction', 'goal_contribution')
             OR item_kind = 'statement' AND item_id IN (
                  SELECT id FROM statement_totals
                   WHERE workspace_id = $1 AND cycle_id = $2 AND status = 'open'))
      ORDER BY type DESC, due_date NULLS LAST, label, item_id`,
    [workspaceId, cycleId],
  );
  return rows;
}

/** O fim do ciclo anterior (maior `reference_month` menor que o dado), se houver (BE-052). */
export async function previousCycleEnd(
  tx: Tx,
  workspaceId: string,
  referenceMonth: IsoDate,
): Promise<IsoDate | undefined> {
  const { rows } = await tx.query<{ end_date: IsoDate }>(
    `SELECT end_date FROM cycles
      WHERE workspace_id = $1 AND reference_month < $2::date
      ORDER BY reference_month DESC LIMIT 1`,
    [workspaceId, referenceMonth],
  );
  return rows[0]?.end_date;
}

export interface InsertCycleInput {
  id?: string | undefined;
  label: string;
  reference_month: IsoDate;
  start_date: IsoDate;
  end_date: IsoDate;
  status: 'planned' | 'open';
  notes: string | null;
}

/**
 * Grava o ciclo (`id` do cliente ou gerado pelo banco). Datas que cruzam outro ciclo viram
 * `409 CYCLE_OVERLAP`; mês repetido, `409 REFERENCE_MONTH_TAKEN` (BE-005).
 */
export async function insertCycle(
  tx: Tx,
  workspaceId: string,
  input: InsertCycleInput,
): Promise<CycleRow> {
  const { rows } = await tx.query<CycleRow>(
    `INSERT INTO cycles (id, workspace_id, label, reference_month, start_date, end_date, status,
                         notes)
     VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, $3, $4, $5, $6, $7::cycle_status, $8)
     RETURNING ${CYCLE_COLUMNS}`,
    [
      input.id ?? null,
      workspaceId,
      input.label,
      input.reference_month,
      input.start_date,
      input.end_date,
      input.status,
      input.notes,
    ],
  );
  return rows[0]!;
}

/** Cartão ativo, com o que as datas da fatura precisam. */
export interface ActiveCardRow {
  id: string;
  closing_day: number | null;
  due_day: number | null;
}

/** Cartões de crédito não arquivados do workspace (BE-052: um por fatura do ciclo novo). */
export async function listActiveCards(tx: Tx, workspaceId: string): Promise<ActiveCardRow[]> {
  const { rows } = await tx.query<ActiveCardRow>(
    `SELECT id, closing_day, due_day FROM accounts
      WHERE workspace_id = $1 AND kind = 'credit_card' AND archived_at IS NULL
      ORDER BY sort_order, id`,
    [workspaceId],
  );
  return rows;
}

/** O ciclo do workspace, travado até o fim da transação (BE-054). */
export async function findCycleForUpdate(
  tx: Tx,
  workspaceId: string,
  cycleId: string,
): Promise<CycleRow | undefined> {
  const { rows } = await tx.query<CycleRow>(
    `SELECT ${CYCLE_COLUMNS} FROM cycles WHERE workspace_id = $1 AND id = $2 FOR UPDATE`,
    [workspaceId, cycleId],
  );
  return rows[0];
}

export interface UpdateCycleFields {
  label?: string | undefined;
  notes?: string | null | undefined;
  start_date?: IsoDate | undefined;
  end_date?: IsoDate | undefined;
}

/**
 * `PATCH` parcial do ciclo (BE-054): só os campos enviados mudam. Datas que cruzam outro ciclo
 * viram `409 CYCLE_OVERLAP`. Sem campos, devolve a linha como está.
 */
export async function updateCycle(
  tx: Tx,
  workspaceId: string,
  cycleId: string,
  fields: UpdateCycleFields,
): Promise<CycleRow> {
  const patch = buildPatch({ ...fields }, 3);
  if (!patch) return (await findCycleForUpdate(tx, workspaceId, cycleId))!;
  const { rows } = await tx.query<CycleRow>(
    `UPDATE cycles SET ${patch.set} WHERE workspace_id = $1 AND id = $2
     RETURNING ${CYCLE_COLUMNS}`,
    [workspaceId, cycleId, ...patch.values],
  );
  return rows[0]!;
}

/** Fatura não paga do ciclo, com os dias do cartão (BE-054: recalcular as datas). */
export interface UnpaidStatementRow {
  id: string;
  due_date: IsoDate | null;
  closing_day: number | null;
  due_day: number | null;
}

/**
 * Faturas não pagas (`settled_at IS NULL`) do ciclo, com os dias de fechamento e vencimento. As de
 * datas ajustadas à mão (`custom_dates`, BE-157) e as fechadas (BE-197) ficam de fora: nenhum recálculo
 * mexe nelas.
 */
export async function listUnpaidStatementsOfCycle(
  tx: Tx,
  workspaceId: string,
  cycleId: string,
): Promise<UnpaidStatementRow[]> {
  const { rows } = await tx.query<UnpaidStatementRow>(
    `SELECT s.id, s.due_date, a.closing_day, a.due_day
       FROM account_statements s
       JOIN accounts a ON a.workspace_id = s.workspace_id AND a.id = s.account_id
      WHERE s.workspace_id = $1 AND s.cycle_id = $2 AND s.settled_at IS NULL
        AND NOT s.custom_dates AND s.closed_on IS NULL
      ORDER BY s.id`,
    [workspaceId, cycleId],
  );
  return rows;
}

/** Lançamentos não excluídos do ciclo com `occurred_on` fora de `[start, end]` (BE-054). */
export async function countTransactionsOutside(
  tx: Tx,
  workspaceId: string,
  cycleId: string,
  start: IsoDate,
  end: IsoDate,
): Promise<number> {
  const { rows } = await tx.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM transactions
      WHERE workspace_id = $1 AND cycle_id = $2 AND deleted_at IS NULL
        AND (occurred_on < $3::date OR occurred_on > $4::date)`,
    [workspaceId, cycleId, start, end],
  );
  return rows[0]!.n;
}

/** Torna o ciclo `open` (BE-055). O chamador fecha o aberto antes (índice único de `open`). */
export async function openCycle(tx: Tx, workspaceId: string, cycleId: string): Promise<CycleRow> {
  const { rows } = await tx.query<CycleRow>(
    `UPDATE cycles SET status = 'open' WHERE workspace_id = $1 AND id = $2
     RETURNING ${CYCLE_COLUMNS}`,
    [workspaceId, cycleId],
  );
  return rows[0]!;
}

/** O ciclo do workspace que contém `date` (`start_date ≤ date ≤ end_date`), se houver (BE-051). */
export async function findCycleContaining(
  tx: Tx,
  workspaceId: string,
  date: IsoDate,
): Promise<CycleRow | undefined> {
  const { rows } = await tx.query<CycleRow>(
    `SELECT ${CYCLE_COLUMNS}
       FROM cycles
      WHERE workspace_id = $1 AND start_date <= $2::date AND end_date >= $2::date`,
    [workspaceId, date],
  );
  return rows[0];
}

/** Ciclo com o fechamento gravado na fatura de um cartão; `null` sem fatura ou sem fechamento. */
export interface CycleWithClosingRow extends CycleRow {
  closing_date: IsoDate | null;
}

/**
 * Ciclos que terminam em `from` ou depois, em ordem, com o fechamento da fatura do cartão em cada
 * um (BE-155): o real, se ela já fechou (BE-197), ou o previsto. Bastam os primeiros: a fatura de uma compra vence em até dois ciclos.
 */
export async function listCyclesWithClosing(
  tx: Tx,
  workspaceId: string,
  accountId: string,
  from: IsoDate,
): Promise<CycleWithClosingRow[]> {
  const { rows } = await tx.query<CycleWithClosingRow>(
    `SELECT c.id, c.label, c.reference_month, c.start_date, c.end_date, c.status, c.notes,
            c.created_at, c.closed_at, COALESCE(s.closed_on, s.closing_date) AS closing_date
       FROM cycles c
       LEFT JOIN account_statements s
              ON s.workspace_id = c.workspace_id AND s.cycle_id = c.id AND s.account_id = $2
      WHERE c.workspace_id = $1 AND c.end_date >= $3::date
      ORDER BY c.start_date
      LIMIT 12`,
    [workspaceId, accountId, from],
  );
  return rows;
}

/**
 * Ciclos que ainda aceitam escrita (`open` e `planned`), em ordem de data. São os que ganham fatura
 * quando um cartão é criado (BE-031).
 */
export async function listWritableCycles(tx: Tx, workspaceId: string): Promise<CycleDatesRow[]> {
  const { rows } = await tx.query<CycleDatesRow>(
    `SELECT id, start_date, end_date
       FROM cycles
      WHERE workspace_id = $1 AND status IN ('open', 'planned')
      ORDER BY start_date, id`,
    [workspaceId],
  );
  return rows;
}

export interface InsertStatementInput {
  accountId: string;
  cycleId: string;
  closingDate: IsoDate | null;
  dueDate: IsoDate | null;
}

/**
 * Fatura de um cartão num ciclo. Idempotente: se já existe (`UNIQUE (account_id, cycle_id)`), nada
 * muda. Devolve `true` quando criou a linha.
 */
export async function insertStatement(
  tx: Tx,
  workspaceId: string,
  input: InsertStatementInput,
): Promise<boolean> {
  const { rowCount } = await tx.query(
    `INSERT INTO account_statements (workspace_id, account_id, cycle_id, closing_date, due_date)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (account_id, cycle_id) DO NOTHING`,
    [workspaceId, input.accountId, input.cycleId, input.closingDate, input.dueDate],
  );
  return rowCount === 1;
}

/** Fatura que pode ter as datas recalculadas, com as datas do ciclo dela. */
export interface RecalculableStatementRow {
  id: string;
  start_date: IsoDate;
  end_date: IsoDate;
}

/**
 * Faturas de um cartão que acompanham a mudança de `closing_day`/`due_day` (BE-033): as **não
 * pagas** (`settled_at IS NULL`) de ciclos **não fechados**. Faturas pagas, de ciclos `closed`
 * com datas ajustadas à mão (`custom_dates`, BE-157) ou já fechadas (BE-197) ficam como estão.
 */
export async function listRecalculableStatements(
  tx: Tx,
  workspaceId: string,
  accountId: string,
): Promise<RecalculableStatementRow[]> {
  const { rows } = await tx.query<RecalculableStatementRow>(
    `SELECT s.id, c.start_date, c.end_date
       FROM account_statements s
       JOIN cycles c ON c.workspace_id = s.workspace_id AND c.id = s.cycle_id
      WHERE s.workspace_id = $1 AND s.account_id = $2
        AND s.settled_at IS NULL AND NOT s.custom_dates AND s.closed_on IS NULL
        AND c.status <> 'closed'
      ORDER BY c.start_date, s.id`,
    [workspaceId, accountId],
  );
  return rows;
}

/**
 * Grava as novas datas de fechamento e vencimento de uma fatura. `custom`: foram ajustadas à mão
 * (BE-157).
 */
export async function updateStatementDates(
  tx: Tx,
  workspaceId: string,
  statementId: string,
  dates: StatementDates,
  custom = false,
): Promise<void> {
  await tx.query(
    `UPDATE account_statements SET closing_date = $3, due_date = $4, custom_dates = $5
      WHERE workspace_id = $1 AND id = $2`,
    [workspaceId, statementId, dates.closingDate, dates.dueDate, custom],
  );
}

/** Trava a fatura até o fim da transação: de dois pedidos, o segundo vê o resultado do primeiro. */
export async function lockStatement(
  tx: Tx,
  workspaceId: string,
  statementId: string,
): Promise<void> {
  await tx.query(
    'SELECT 1 FROM account_statements WHERE workspace_id = $1 AND id = $2 FOR UPDATE',
    [workspaceId, statementId],
  );
}

/** Grava o fechamento real de uma fatura, ou o apaga com `null` (BE-197). */
export async function updateStatementClose(
  tx: Tx,
  workspaceId: string,
  statementId: string,
  close: { closedOn: IsoDate; amountCents: number } | null,
): Promise<void> {
  await tx.query(
    `UPDATE account_statements SET closed_on = $3, closed_amount_cents = $4
      WHERE workspace_id = $1 AND id = $2`,
    [workspaceId, statementId, close?.closedOn ?? null, close?.amountCents ?? null],
  );
}

/** O que está em volta de uma fatura (BE-197). */
export interface StatementNeighborsRow {
  /** Fechamento, real ou previsto, da fatura do mesmo cartão no mês anterior. */
  previous_closing: IsoDate | null;
  /** Ciclo do mês seguinte. */
  next_id: string | null;
  next_label: string | null;
  next_status: CycleStatusValue | null;
}

/** Os vizinhos de uma fatura que existe, pelo mês de referência do ciclo dela. */
export async function findStatementNeighbors(
  tx: Tx,
  workspaceId: string,
  statementId: string,
): Promise<StatementNeighborsRow> {
  const { rows } = await tx.query<StatementNeighborsRow>(
    `SELECT COALESCE(ps.closed_on, ps.closing_date) AS previous_closing,
            n.id AS next_id, n.label AS next_label, n.status::text AS next_status
       FROM account_statements s
       JOIN cycles c ON c.workspace_id = s.workspace_id AND c.id = s.cycle_id
       LEFT JOIN cycles p ON p.workspace_id = c.workspace_id
             AND p.reference_month = (c.reference_month - interval '1 month')::date
       LEFT JOIN account_statements ps ON ps.cycle_id = p.id AND ps.account_id = s.account_id
       LEFT JOIN cycles n ON n.workspace_id = c.workspace_id
             AND n.reference_month = (c.reference_month + interval '1 month')::date
      WHERE s.workspace_id = $1 AND s.id = $2`,
    [workspaceId, statementId],
  );
  return rows[0]!;
}

export interface MisplacedPurchaseRow {
  id: string;
  cycle_id: string;
  description: string;
  occurred_on: IsoDate;
  amount_cents: number;
}

/**
 * Compras do cartão do lado errado de `closedOn` (BE-197): neste ciclo, as posteriores; no seguinte
 * (se `nextCycleId`), as feitas até o dia. Parcelas e recorrentes ficam de fora, porque a data deles
 * é gerada pelo ciclo, e não é a da compra.
 */
export async function listMisplacedPurchases(
  tx: Tx,
  workspaceId: string,
  f: { accountId: string; cycleId: string; nextCycleId: string | null; closedOn: IsoDate },
): Promise<MisplacedPurchaseRow[]> {
  const { rows } = await tx.query<MisplacedPurchaseRow>(
    `SELECT id, cycle_id, description, occurred_on, amount_cents
       FROM transactions
      WHERE workspace_id = $1 AND account_id = $2 AND deleted_at IS NULL AND type = 'expense'
        AND installment_plan_id IS NULL AND recurring_template_id IS NULL
        AND (cycle_id = $3 AND occurred_on > $5::date
             OR cycle_id = $4::uuid AND occurred_on <= $5::date)
      ORDER BY occurred_on, description, id`,
    [workspaceId, f.accountId, f.cycleId, f.nextCycleId, f.closedOn],
  );
  return rows;
}

/** Se a conta tem fatura fechada com o valor real num ciclo não fechado (BE-197). */
export async function hasClosedStatements(
  tx: Tx,
  workspaceId: string,
  accountId: string,
): Promise<boolean> {
  const { rows } = await tx.query<{ exists: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM account_statements s
         JOIN cycles c ON c.workspace_id = s.workspace_id AND c.id = s.cycle_id
        WHERE s.workspace_id = $1 AND s.account_id = $2
          AND s.closed_on IS NOT NULL AND c.status <> 'closed')`,
    [workspaceId, accountId],
  );
  return rows[0]!.exists;
}

/**
 * Apaga as faturas de uma conta nos ciclos não fechados (BE-033: o cartão deixou de ser cartão; sem
 * lançamentos, essas faturas estão vazias). As de ciclos `closed` ficam, como histórico.
 */
export async function deleteWritableStatements(
  tx: Tx,
  workspaceId: string,
  accountId: string,
): Promise<void> {
  await tx.query(
    `DELETE FROM account_statements s
      USING cycles c
      WHERE s.workspace_id = $1 AND s.account_id = $2
        AND c.workspace_id = s.workspace_id AND c.id = s.cycle_id AND c.status <> 'closed'`,
    [workspaceId, accountId],
  );
}

/**
 * Mês de referência "atual" do workspace (BE-034): o `reference_month` do ciclo `open`; sem ciclo
 * aberto, o dia 1 do mês corrente no fuso do usuário da requisição (`users.timezone`, padrão
 * `America/Sao_Paulo`).
 */
export async function currentReferenceMonth(tx: Tx, workspaceId: string): Promise<IsoDate> {
  const { rows } = await tx.query<{ month: IsoDate }>(
    `SELECT COALESCE(
              (SELECT reference_month FROM cycles WHERE workspace_id = $1 AND status = 'open'),
              date_trunc('month', now() AT TIME ZONE COALESCE(
                (SELECT timezone FROM users WHERE id = current_app_user()),
                'America/Sao_Paulo'))::date
            ) AS month`,
    [workspaceId],
  );
  return rows[0]!.month;
}

/**
 * Apaga as faturas da conta em ciclos `planned` que não têm lançamento (não excluído) dela nem
 * resto da fatura anterior (BE-117), nem foram fechadas com o valor real (BE-197)
 * (BE-034: a conta foi arquivada e não deve aparecer no checklist dos próximos ciclos). Faturas
 * de ciclos `open`/`closed`, ou com lançamento, ficam.
 */
export async function deleteEmptyPlannedStatements(
  tx: Tx,
  workspaceId: string,
  accountId: string,
): Promise<void> {
  await tx.query(
    `DELETE FROM account_statements s
      USING cycles c
      WHERE s.workspace_id = $1 AND s.account_id = $2
        AND c.workspace_id = s.workspace_id AND c.id = s.cycle_id AND c.status = 'planned'
        AND s.closed_on IS NULL
        AND NOT EXISTS (SELECT 1 FROM transactions t
                         WHERE t.workspace_id = s.workspace_id AND t.account_id = s.account_id
                           AND t.cycle_id = s.cycle_id AND t.deleted_at IS NULL)
        AND NOT EXISTS (SELECT 1 FROM balance_carryovers k
                         WHERE k.account_id = s.account_id AND k.to_cycle_id = s.cycle_id)`,
    [workspaceId, accountId],
  );
}

/** Saldo de uma pessoa no ciclo e o que ficou de ciclos anteriores (BE-104). */
export interface CyclePersonBalanceRow {
  person_id: string;
  name: string;
  owed_cents: number;
  i_owe_cents: number;
  settled_cents: number;
  received_cents: number;
  paid_cents: number;
  carried_in_cents: number;
  carried_out_cents: number;
  balance_cents: number;
  agreed_cents: number | null;
  forecast_in_cents: number;
  deferred_cents: number;
  pending_cents: number;
  previous_balance_cents: number;
}

/**
 * `person_cycle_expected` do ciclo, por pessoa (menos "eu"), mais a soma dos saldos dela nos
 * ciclos com `reference_month` anterior. Fica de fora quem não tem movimento nem previsão no ciclo
 * e não tem saldo anterior. Pessoa arquivada com saldo aparece.
 */
export async function listCyclePeopleBalances(
  tx: Tx,
  workspaceId: string,
  cycleId: string,
): Promise<CyclePersonBalanceRow[]> {
  const { rows } = await tx.query<CyclePersonBalanceRow>(
    `WITH cur AS (
       SELECT * FROM person_cycle_expected WHERE workspace_id = $1 AND cycle_id = $2
     ), prev AS (
       SELECT b.person_id, SUM(b.balance_cents) AS previous_balance_cents
         FROM person_cycle_balances b
         JOIN cycles c ON c.workspace_id = b.workspace_id AND c.id = b.cycle_id
        WHERE b.workspace_id = $1
          AND c.reference_month < (SELECT reference_month FROM cycles
                                    WHERE workspace_id = $1 AND id = $2)
        GROUP BY b.person_id
     )
     SELECT p.id AS person_id, p.name,
            COALESCE(cur.owed_cents, 0)::int8 AS owed_cents,
            COALESCE(cur.i_owe_cents, 0)::int8 AS i_owe_cents,
            COALESCE(cur.settled_cents, 0)::int8 AS settled_cents,
            COALESCE(cur.received_cents, 0)::int8 AS received_cents,
            COALESCE(cur.paid_cents, 0)::int8 AS paid_cents,
            COALESCE(cur.carried_in_cents, 0)::int8 AS carried_in_cents,
            COALESCE(cur.carried_out_cents, 0)::int8 AS carried_out_cents,
            COALESCE(cur.balance_cents, 0)::int8 AS balance_cents,
            a.amount_cents AS agreed_cents,
            COALESCE(cur.forecast_in_cents, 0)::int8 AS forecast_in_cents,
            COALESCE(cur.deferred_cents, 0)::int8 AS deferred_cents,
            COALESCE(cur.pending_cents, 0)::int8 AS pending_cents,
            COALESCE(prev.previous_balance_cents, 0)::int8 AS previous_balance_cents
       FROM people p
       LEFT JOIN cur ON cur.person_id = p.id
       LEFT JOIN prev ON prev.person_id = p.id
       LEFT JOIN person_cycle_agreements a ON a.person_id = p.id AND a.cycle_id = $2
      WHERE p.workspace_id = $1 AND NOT p.is_self
        AND (cur.person_id IS NOT NULL OR COALESCE(prev.previous_balance_cents, 0) <> 0)
      ORDER BY COALESCE(cur.balance_cents, 0) + COALESCE(prev.previous_balance_cents, 0) DESC,
               lower(p.name), p.id`,
    [workspaceId, cycleId],
  );
  return rows;
}

/** O que o usuário fez num ciclo e some com ele (BE-179). */
export interface CycleDeletionRow {
  manual_transactions_count: number;
  manual_expense_cents: number;
  manual_income_cents: number;
  settled_count: number;
  settlements_count: number;
  goal_movements_count: number;
  adjustments_count: number;
}

/**
 * Conta o que não volta se o ciclo for excluído e criado de novo (BE-179). Lançamento à mão é o que
 * não veio de recorrente nem de parcelamento; os pagos dele não contam de novo em `settled_count`.
 */
export async function countDeletion(
  tx: Tx,
  workspaceId: string,
  cycleId: string,
): Promise<CycleDeletionRow> {
  const { rows } = await tx.query<CycleDeletionRow>(
    `WITH tx AS (
       SELECT type, amount_cents, settled_at, custom_dates, custom_amount,
              recurring_template_id IS NULL AND installment_plan_id IS NULL AS manual
         FROM transactions
        WHERE workspace_id = $1 AND cycle_id = $2 AND deleted_at IS NULL
     ), st AS (
       SELECT settled_at, custom_dates OR closed_on IS NOT NULL AS adjusted FROM account_statements
        WHERE workspace_id = $1 AND cycle_id = $2
     )
     SELECT (SELECT count(*) FROM tx WHERE manual)::int AS manual_transactions_count,
            (SELECT COALESCE(SUM(amount_cents), 0) FROM tx
              WHERE manual AND type = 'expense')::int8 AS manual_expense_cents,
            (SELECT COALESCE(SUM(amount_cents), 0) FROM tx
              WHERE manual AND type = 'income')::int8 AS manual_income_cents,
            ((SELECT count(*) FROM tx WHERE NOT manual AND settled_at IS NOT NULL)
             + (SELECT count(*) FROM st WHERE settled_at IS NOT NULL))::int AS settled_count,
            (SELECT count(*) FROM settlements
              WHERE workspace_id = $1 AND cycle_id = $2)::int AS settlements_count,
            (SELECT count(*) FROM goal_movements
              WHERE workspace_id = $1 AND cycle_id = $2)::int AS goal_movements_count,
            ((SELECT count(*) FROM tx WHERE NOT manual AND (custom_dates OR custom_amount))
             + (SELECT count(*) FROM st WHERE adjusted)
             + (SELECT count(*) FROM person_cycle_agreements
                 WHERE workspace_id = $1 AND cycle_id = $2)
             + (SELECT count(*) FROM budgets WHERE workspace_id = $1 AND cycle_id = $2)
             + (SELECT count(*) FROM budget_closures
                 WHERE workspace_id = $1 AND cycle_id = $2))::int AS adjustments_count`,
    [workspaceId, cycleId],
  );
  return rows[0]!;
}

/**
 * Apaga de vez o ciclo e o conteúdo dele (BE-179), inclusive os lançamentos já excluídos, que ainda
 * apontam para ele. Faturas, orçamentos e aportes planejados do ciclo saem em cascata. O que passou
 * de outros ciclos sai antes, em `redirectCarriedInto`.
 */
export async function deleteCycleRows(tx: Tx, workspaceId: string, cycleId: string): Promise<void> {
  for (const table of [
    'transactions',
    'settlements',
    'goal_movements',
    'person_cycle_agreements',
  ] as const) {
    await tx.query(`DELETE FROM ${table} WHERE workspace_id = $1 AND cycle_id = $2`, [
      workspaceId,
      cycleId,
    ]);
  }
  await tx.query('DELETE FROM cycles WHERE workspace_id = $1 AND id = $2', [workspaceId, cycleId]);
}
