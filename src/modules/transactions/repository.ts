// Só SQL. Funções pequenas, nomeadas pelo que fazem.
import type { Tx } from '../../db/tx.js';
import type { PageCursor } from '../../lib/cursor.js';
import type { IsoDate } from '../../lib/dates.js';
import { statementPaid } from '../shared/statements.js';

/** Linha de lançamento como a API precisa (sem as partes, que vêm de `load.ts`). */
export interface TransactionRow {
  id: string;
  cycle_id: string;
  type: 'expense' | 'income';
  account_id: string | null;
  category_id: string | null;
  description: string;
  amount_cents: number;
  occurred_on: IsoDate;
  due_date: IsoDate | null;
  custom_dates: boolean;
  custom_amount: boolean;
  settled_at: Date | null;
  is_settled: boolean;
  counterparty_person_id: string | null;
  paid_by_person_id: string | null;
  split_rule_id: string | null;
  my_amount_cents: number;
  installment_plan_id: string | null;
  installment_number: number | null;
  installments_count: number | null;
  recurring_template_id: string | null;
  notes: string | null;
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
  /** `created_at` com microssegundos, para o cursor (BE-070). */
  created_at_text: string;
}

/** Filtros de `GET {ws}/transactions`, já normalizados pelo serviço. */
export interface TransactionFilters {
  cycleId?: string | undefined;
  accountIds?: string[] | undefined;
  accountNone?: boolean | undefined;
  categoryIds?: string[] | undefined;
  categoryNone?: boolean | undefined;
  type?: 'expense' | 'income' | undefined;
  personId?: string | undefined;
  installments?: 'only' | 'exclude' | undefined;
  generalBudget?: boolean | undefined;
  pendingOnly?: boolean | undefined;
  q?: string | undefined;
  from?: IsoDate | undefined;
  to?: IsoDate | undefined;
}

/** Posição na ordenação `(occurred_on, created_at, id) DESC`. */
export type TransactionCursor = PageCursor;

/**
 * `FROM` comum à página e aos totais. A view `transactions_effective` já tira os excluídos e dá
 * `my_amount_cents`; a fatura do cartão (`st`) diz se o lançamento de cartão está pago.
 */
const FROM = `
  FROM transactions_effective t
  LEFT JOIN accounts a ON a.id = t.account_id
  LEFT JOIN account_statements st
         ON a.kind = 'credit_card' AND st.account_id = t.account_id AND st.cycle_id = t.cycle_id`;

/**
 * Receita ou despesa com uma pessoa (BE-168) que não foi marcada, mas entrou na conta dela, e essa
 * conta está zerada no ciclo. Saldo que passou para outro ciclo não foi acertado.
 */
function settledWithPerson(t: string): string {
  return `(${t}.counterparty_person_id IS NOT NULL
    AND EXISTS (SELECT 1 FROM person_entries pe
                  JOIN person_cycle_balances b
                    ON b.workspace_id = pe.workspace_id AND b.cycle_id = pe.cycle_id
                   AND b.person_id = pe.person_id
                 WHERE pe.id = ${t}.id AND b.balance_cents = 0 AND b.carried_out_cents = 0))`;
}

/**
 * Pago: com fatura (cartão), a fatura está quitada; sem fatura, `settled_at`. Não é o `COALESCE` da
 * especificação: `st.settled_at IS NOT NULL` dá `false` (e não `NULL`) quando não há fatura, e o
 * `COALESCE` nunca chegaria ao `settled_at` das outras contas.
 */
const IS_SETTLED = `CASE WHEN st.id IS NOT NULL THEN ${statementPaid('st')}
                         ELSE t.settled_at IS NOT NULL OR ${settledWithPerson('t')} END`;

/** `%`, `_` e `\` viram literais num `ILIKE`. */
const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

/** Monta o `WHERE` dos filtros; aplicado igual na página e nos totais. */
function buildWhere(workspaceId: string, f: TransactionFilters) {
  const params: unknown[] = [workspaceId];
  const p = (v: unknown) => {
    params.push(v);
    return `$${params.length}`;
  };
  const conds = ['t.workspace_id = $1'];

  if (f.cycleId) conds.push(`t.cycle_id = ${p(f.cycleId)}`);
  if (f.accountIds || f.accountNone) {
    conds.push(
      `(t.account_id = ANY(${p(f.accountIds ?? [])}::uuid[])` +
        (f.accountNone ? ' OR t.account_id IS NULL)' : ')'),
    );
  }
  if (f.categoryIds || f.categoryNone) {
    const ids = p(f.categoryIds ?? []);
    conds.push(
      `(t.category_id IN (SELECT id FROM categories
                           WHERE workspace_id = $1
                             AND (id = ANY(${ids}::uuid[]) OR parent_id = ANY(${ids}::uuid[])))` +
        (f.categoryNone ? ' OR t.category_id IS NULL)' : ')'),
    );
  }
  if (f.type) conds.push(`t.type = ${p(f.type)}::entry_type`);
  if (f.personId) {
    const person = p(f.personId);
    conds.push(
      `(EXISTS (SELECT 1 FROM transaction_shares sh
                 WHERE sh.transaction_id = t.id AND sh.person_id = ${person})
        OR t.paid_by_person_id = ${person} OR t.counterparty_person_id = ${person})`,
    );
  }
  if (f.installments === 'only') conds.push('t.installment_plan_id IS NOT NULL');
  if (f.installments === 'exclude') conds.push('t.installment_plan_id IS NULL');
  if (f.generalBudget) {
    conds.push('t.id IN (SELECT id FROM general_budget_entries WHERE workspace_id = $1)');
  }
  if (f.pendingOnly) conds.push(`NOT ${IS_SETTLED}`);
  if (f.q) {
    conds.push(`unaccent(t.description) ILIKE '%' || unaccent(${p(escapeLike(f.q))}) || '%'`);
  }
  if (f.from) conds.push(`t.occurred_on >= ${p(f.from)}::date`);
  if (f.to) conds.push(`t.occurred_on <= ${p(f.to)}::date`);

  return { where: conds.join('\n    AND '), params, p };
}

/** Colunas do objeto Lançamento (menos as partes). */
const COLUMNS = `
  t.id, t.cycle_id, t.type::text AS type, t.account_id, t.category_id, t.description,
  t.amount_cents::int8 AS amount_cents, t.occurred_on, t.due_date,
  (SELECT x.custom_dates FROM transactions x WHERE x.id = t.id) AS custom_dates,
  (SELECT x.custom_amount FROM transactions x WHERE x.id = t.id) AS custom_amount, t.settled_at,
  ${IS_SETTLED} AS is_settled, t.counterparty_person_id, t.paid_by_person_id,
  t.split_rule_id,
  t.my_amount_cents::int8 AS my_amount_cents, t.installment_plan_id, t.installment_number,
  p.installments_count::int AS installments_count, t.recurring_template_id, t.notes, t.created_by,
  t.created_at, t.updated_at,
  to_char(t.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at_text`;

/**
 * Uma página de lançamentos em `(occurred_on, created_at, id) DESC`, depois do `cursor`. Busca
 * `limit + 1` linhas: a sobra diz se há próxima página.
 */
export async function listTransactionRows(
  tx: Tx,
  workspaceId: string,
  filters: TransactionFilters,
  limit: number,
  cursor?: TransactionCursor,
): Promise<TransactionRow[]> {
  const { where, params, p } = buildWhere(workspaceId, filters);
  const after = cursor
    ? `\n    AND (t.occurred_on, t.created_at, t.id) < (${p(cursor.o)}::date, ${p(cursor.c)}::timestamptz, ${p(cursor.i)}::uuid)`
    : '';
  const { rows } = await tx.query<TransactionRow>(
    `SELECT ${COLUMNS}
     ${FROM}
       LEFT JOIN installment_plans p ON p.id = t.installment_plan_id
      WHERE ${where}${after}
      ORDER BY t.occurred_on DESC, t.created_at DESC, t.id DESC
      LIMIT ${p(limit + 1)}`,
    params,
  );
  return rows;
}

export interface TotalsRow {
  account_id: string | null;
  count: number;
  expense_cents: number;
  income_cents: number;
  my_expense_cents: number;
  my_income_cents: number;
}

const EMPTY_TOTALS: TotalsRow = {
  account_id: null,
  count: 0,
  expense_cents: 0,
  income_cents: 0,
  my_expense_cents: 0,
  my_income_cents: 0,
};

/**
 * Totais do filtro inteiro (sem cursor nem limite): o geral e por conta, com `GROUPING SETS`.
 * Despesa e receita vêm separadas; estorno (despesa negativa) reduz a despesa (BE-118).
 * `is_total` marca a linha do total geral. Por conta: ordem das contas, sem conta por último.
 */
export async function transactionTotals(
  tx: Tx,
  workspaceId: string,
  filters: TransactionFilters,
): Promise<{ total: TotalsRow; byAccount: TotalsRow[] }> {
  const { where, params } = buildWhere(workspaceId, filters);
  const { rows } = await tx.query<TotalsRow & { is_total: boolean }>(
    `SELECT t.account_id, GROUPING(t.account_id) = 1 AS is_total,
            count(*)::int AS count,
            COALESCE(SUM(t.amount_cents) FILTER (WHERE t.type = 'expense'), 0)::int8
              AS expense_cents,
            COALESCE(SUM(t.amount_cents) FILTER (WHERE t.type = 'income'), 0)::int8
              AS income_cents,
            COALESCE(SUM(t.my_amount_cents) FILTER (WHERE t.type = 'expense'), 0)::int8
              AS my_expense_cents,
            COALESCE(SUM(t.my_amount_cents) FILTER (WHERE t.type = 'income'), 0)::int8
              AS my_income_cents
     ${FROM}
      WHERE ${where}
      GROUP BY GROUPING SETS ((), (t.account_id, a.sort_order, a.name))
      ORDER BY GROUPING(t.account_id) DESC, a.sort_order NULLS LAST, a.name, t.account_id`,
    params,
  );
  const strip = (r: TotalsRow & { is_total: boolean }): TotalsRow => ({
    account_id: r.account_id,
    count: r.count,
    expense_cents: r.expense_cents,
    income_cents: r.income_cents,
    my_expense_cents: r.my_expense_cents,
    my_income_cents: r.my_income_cents,
  });
  const totalRow = rows.find((r) => r.is_total);
  return {
    total: totalRow ? strip(totalRow) : EMPTY_TOTALS,
    byAccount: rows.filter((r) => !r.is_total).map(strip),
  };
}

export interface ShareRow {
  transaction_id: string;
  person_id: string;
  person_name: string;
  amount_cents: number;
}

/** Partes dos lançamentos dados, numa consulta só, por nome da pessoa. */
export async function listShares(tx: Tx, transactionIds: string[]): Promise<ShareRow[]> {
  if (transactionIds.length === 0) return [];
  const { rows } = await tx.query<ShareRow>(
    `SELECT s.transaction_id, s.person_id, p.name AS person_name,
            s.amount_cents::int8 AS amount_cents
       FROM transaction_shares s
       JOIN people p ON p.id = s.person_id
      WHERE s.transaction_id = ANY($1::uuid[])
      ORDER BY p.name, s.person_id`,
    [transactionIds],
  );
  return rows;
}

/** Um lançamento (não excluído) do workspace, no formato da API, sem as partes. */
export async function findTransactionRow(
  tx: Tx,
  workspaceId: string,
  transactionId: string,
): Promise<TransactionRow | undefined> {
  const { rows } = await tx.query<TransactionRow>(
    `SELECT ${COLUMNS}
     ${FROM}
       LEFT JOIN installment_plans p ON p.id = t.installment_plan_id
      WHERE t.workspace_id = $1 AND t.id = $2`,
    [workspaceId, transactionId],
  );
  return rows[0];
}

/** Referência citada por um lançamento: existe no workspace e está arquivada? */
export interface RefRow {
  id: string;
  archived: boolean;
}

/** Conta citada por um lançamento (BE-071/073): tipo e dias, para fatura e pagamento. */
export interface AccountRefRow extends RefRow {
  kind: string;
  closing_day: number | null;
  due_day: number | null;
}

/** Categoria citada por um lançamento: o `scope` decide se serve para o `type`. */
export interface CategoryRefRow extends RefRow {
  scope: 'expense' | 'income' | 'both';
}

/**
 * Conta, categoria, pessoa contraparte, quem pagou e regra citadas por um lançamento, travadas com
 * `FOR SHARE` até o fim da transação (ninguém as arquiva no meio da gravação). `undefined` =
 * não existe no workspace.
 */
export async function findTransactionRefs(
  tx: Tx,
  workspaceId: string,
  ids: {
    accountId: string | null;
    categoryId: string | null;
    personId: string | null;
    ruleId: string | null;
    payerId?: string | null;
  },
): Promise<{
  account: AccountRefRow | undefined;
  category: CategoryRefRow | undefined;
  person: RefRow | undefined;
  payer: RefRow | undefined;
  rule: RefRow | undefined;
}> {
  const one = async <R extends RefRow>(sql: string, id: string | null) =>
    id ? (await tx.query<R>(sql, [workspaceId, id])).rows[0] : undefined;
  const person = (id: string | null) =>
    one<RefRow>(
      `SELECT id, archived_at IS NOT NULL AS archived
         FROM people WHERE workspace_id = $1 AND id = $2 FOR SHARE`,
      id,
    );
  return {
    account: await one<AccountRefRow>(
      `SELECT id, kind::text AS kind, closing_day, due_day, archived_at IS NOT NULL AS archived
         FROM accounts WHERE workspace_id = $1 AND id = $2 FOR SHARE`,
      ids.accountId,
    ),
    category: await one<CategoryRefRow>(
      `SELECT id, scope::text AS scope, archived_at IS NOT NULL AS archived
         FROM categories WHERE workspace_id = $1 AND id = $2 FOR SHARE`,
      ids.categoryId,
    ),
    person: await person(ids.personId),
    payer: await person(ids.payerId ?? null),
    rule: await one<RefRow>(
      `SELECT id, archived_at IS NOT NULL AS archived
         FROM split_rules WHERE workspace_id = $1 AND id = $2 FOR SHARE`,
      ids.ruleId,
    ),
  };
}

export interface InsertTransactionFields {
  id: string | undefined;
  cycle_id: string;
  type: 'expense' | 'income';
  account_id: string | null;
  category_id: string | null;
  description: string;
  amount_cents: number;
  occurred_on: IsoDate;
  due_date: IsoDate | null;
  settled_at: Date | null;
  counterparty_person_id: string | null;
  paid_by_person_id: string | null;
  split_rule_id: string | null;
  notes: string | null;
}

/**
 * Grava o lançamento (`id` do cliente ou gerado), com `created_by = current_app_user()`, e
 * devolve o `id`. `id` repetido lança `23505 transactions_pkey` (`409 DUPLICATE_ID`).
 */
export async function insertTransaction(
  tx: Tx,
  workspaceId: string,
  f: InsertTransactionFields,
): Promise<string> {
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO transactions (id, workspace_id, cycle_id, type, account_id, category_id,
                               description, amount_cents, occurred_on, due_date, settled_at,
                               counterparty_person_id, split_rule_id, notes,
                               paid_by_person_id, created_by)
     VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, $3, $4::entry_type, $5, $6, $7, $8, $9,
             $10, $11, $12, $13, $14, $15, current_app_user())
     RETURNING id`,
    [
      f.id ?? null,
      workspaceId,
      f.cycle_id,
      f.type,
      f.account_id,
      f.category_id,
      f.description,
      f.amount_cents,
      f.occurred_on,
      f.due_date,
      f.settled_at,
      f.counterparty_person_id,
      f.split_rule_id,
      f.notes,
      f.paid_by_person_id,
    ],
  );
  return rows[0]!.id;
}

/** Colunas gravadas de um lançamento, travado para edição (BE-073). */
export interface TransactionForUpdateRow {
  id: string;
  cycle_id: string;
  type: 'expense' | 'income';
  account_id: string | null;
  category_id: string | null;
  description: string;
  amount_cents: number;
  occurred_on: IsoDate;
  due_date: IsoDate | null;
  custom_dates: boolean;
  custom_amount: boolean;
  settled_at: Date | null;
  counterparty_person_id: string | null;
  paid_by_person_id: string | null;
  split_rule_id: string | null;
  installment_plan_id: string | null;
  recurring_template_id: string | null;
  notes: string | null;
}

/** O lançamento não excluído, com `FOR UPDATE` (BE-073). */
export async function findTransactionForUpdate(
  tx: Tx,
  workspaceId: string,
  transactionId: string,
): Promise<TransactionForUpdateRow | undefined> {
  const { rows } = await tx.query<TransactionForUpdateRow>(
    `SELECT id, cycle_id, type::text AS type, account_id, category_id, description,
            amount_cents::int8 AS amount_cents, occurred_on, due_date, custom_dates, custom_amount,
            settled_at, counterparty_person_id, paid_by_person_id, split_rule_id, installment_plan_id,
            recurring_template_id, notes
       FROM transactions
      WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL
      FOR UPDATE`,
    [workspaceId, transactionId],
  );
  return rows[0];
}

/** Grava os campos editáveis do lançamento; `updated_at` fica com o gatilho (BE-073). */
export async function updateTransaction(
  tx: Tx,
  workspaceId: string,
  transactionId: string,
  f: Omit<InsertTransactionFields, 'id'> & { custom_dates: boolean; custom_amount: boolean },
): Promise<void> {
  await tx.query(
    `UPDATE transactions
        SET cycle_id = $3, type = $4::entry_type, account_id = $5, category_id = $6,
            description = $7, amount_cents = $8, occurred_on = $9, due_date = $10,
            settled_at = $11, counterparty_person_id = $12, split_rule_id = $13, notes = $14,
            paid_by_person_id = $15, custom_dates = $16, custom_amount = $17
      WHERE workspace_id = $1 AND id = $2`,
    [
      workspaceId,
      transactionId,
      f.cycle_id,
      f.type,
      f.account_id,
      f.category_id,
      f.description,
      f.amount_cents,
      f.occurred_on,
      f.due_date,
      f.settled_at,
      f.counterparty_person_id,
      f.split_rule_id,
      f.notes,
      f.paid_by_person_id,
      f.custom_dates,
      f.custom_amount,
    ],
  );
}

/**
 * Vencimento que o cadastro dá a um lançamento gerado (BE-158), com o ciclo e a conta que ele vai
 * ter: o dia do recorrente ou, na parcela, o do plano ou o da conta. `day` nulo: sem dia, ou cartão.
 */
export async function findGeneratedDueDay(
  tx: Tx,
  workspaceId: string,
  transactionId: string,
  { cycleId, accountId }: { cycleId: string; accountId: string | null },
): Promise<{ day: number | null; start_date: IsoDate; end_date: IsoDate }> {
  const { rows } = await tx.query<{ day: number | null; start_date: IsoDate; end_date: IsoDate }>(
    `SELECT CASE WHEN a.kind = 'credit_card' THEN NULL
                 WHEN t.recurring_template_id IS NOT NULL THEN r.day_of_month
                 ELSE COALESCE(ip.due_day, a.due_day) END AS day,
            c.start_date, c.end_date
       FROM transactions t
       JOIN cycles c ON c.workspace_id = t.workspace_id AND c.id = $3
       LEFT JOIN accounts a ON a.workspace_id = t.workspace_id AND a.id = $4
       LEFT JOIN recurring_templates r
              ON r.workspace_id = t.workspace_id AND r.id = t.recurring_template_id
       LEFT JOIN installment_plans ip
              ON ip.workspace_id = t.workspace_id AND ip.id = t.installment_plan_id
      WHERE t.workspace_id = $1 AND t.id = $2`,
    [workspaceId, transactionId, cycleId, accountId],
  );
  return rows[0]!;
}

/** Partes gravadas de um lançamento, como entrada de `validateManualShares` (BE-073). */
export async function listShareInputs(
  tx: Tx,
  transactionId: string,
): Promise<{ person_id: string; amount_cents: number }[]> {
  const { rows } = await tx.query<{ person_id: string; amount_cents: number }>(
    `SELECT person_id, amount_cents::int8 AS amount_cents
       FROM transaction_shares WHERE transaction_id = $1 ORDER BY person_id`,
    [transactionId],
  );
  return rows;
}

/** Exclusão suave (BE-074): as partes ficam, e as views ignoram o lançamento excluído. */
export async function softDeleteTransaction(
  tx: Tx,
  workspaceId: string,
  transactionId: string,
): Promise<void> {
  await tx.query('UPDATE transactions SET deleted_at = now() WHERE workspace_id = $1 AND id = $2', [
    workspaceId,
    transactionId,
  ]);
}

/** A fatura do cartão no ciclo, se existe (BE-075: o `statement_id` do erro). */
export async function findStatementId(
  tx: Tx,
  workspaceId: string,
  accountId: string,
  cycleId: string,
): Promise<string | null> {
  const { rows } = await tx.query<{ id: string }>(
    `SELECT id FROM account_statements
      WHERE workspace_id = $1 AND account_id = $2 AND cycle_id = $3`,
    [workspaceId, accountId, cycleId],
  );
  return rows[0]?.id ?? null;
}

/** Marca (`settledAt`) ou desmarca (`null`) o pagamento do lançamento (BE-075, BE-076). */
export async function setTransactionSettledAt(
  tx: Tx,
  workspaceId: string,
  transactionId: string,
  settledAt: Date | string | null,
): Promise<void> {
  await tx.query('UPDATE transactions SET settled_at = $3 WHERE workspace_id = $1 AND id = $2', [
    workspaceId,
    transactionId,
    settledAt,
  ]);
}

/** Lançamento para restaurar (BE-077), excluído ou não, travado. */
export interface DeletedTransactionRow {
  id: string;
  cycle_id: string;
  installment_plan_id: string | null;
  deleted: boolean;
  /** Excluído há mais de 24 horas, pelo relógio do banco. */
  expired: boolean;
}

export async function findTransactionIncludingDeleted(
  tx: Tx,
  workspaceId: string,
  transactionId: string,
): Promise<DeletedTransactionRow | undefined> {
  const { rows } = await tx.query<DeletedTransactionRow>(
    `SELECT id, cycle_id, installment_plan_id, deleted_at IS NOT NULL AS deleted,
            COALESCE(deleted_at <= now() - interval '24 hours', false) AS expired
       FROM transactions
      WHERE workspace_id = $1 AND id = $2
      FOR UPDATE`,
    [workspaceId, transactionId],
  );
  return rows[0];
}

/** Desfaz a exclusão suave (BE-077): partes, regra, recorrente e pagamento ficaram na linha. */
export async function restoreTransaction(
  tx: Tx,
  workspaceId: string,
  transactionId: string,
): Promise<void> {
  await tx.query('UPDATE transactions SET deleted_at = NULL WHERE workspace_id = $1 AND id = $2', [
    workspaceId,
    transactionId,
  ]);
}

/** O id da pessoa "eu" do workspace (BE-111: `paid_by_person_id` = "eu" vira `null`). */
export async function findSelfId(tx: Tx, workspaceId: string): Promise<string | undefined> {
  const { rows } = await tx.query<{ id: string }>(
    'SELECT id FROM people WHERE workspace_id = $1 AND is_self',
    [workspaceId],
  );
  return rows[0]?.id;
}

/**
 * O valor de lançamentos excluídos, por id. O histórico guarda só a exclusão; o `deleted_at` dela garante
 * que o lançamento não foi restaurado e alterado depois.
 */
export async function deletedTransactionAmounts(
  tx: Tx,
  workspaceId: string,
  deletions: readonly { id: string; deleted_at: string }[],
): Promise<Map<string, number>> {
  if (deletions.length === 0) return new Map();
  const { rows } = await tx.query<{ id: string; amount_cents: number }>(
    `SELECT t.id, t.amount_cents
       FROM transactions t
       JOIN unnest($2::uuid[], $3::timestamptz[]) AS d (id, deleted_at)
         ON d.id = t.id AND d.deleted_at = t.deleted_at
      WHERE t.workspace_id = $1`,
    [workspaceId, deletions.map((d) => d.id), deletions.map((d) => d.deleted_at)],
  );
  return new Map(rows.map((row) => [row.id, row.amount_cents]));
}
