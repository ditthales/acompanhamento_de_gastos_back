// Só SQL. Funções pequenas, nomeadas pelo que fazem.
// BE-087 criou o que a geração de parcelas (`sync.ts`) precisa; BE-081 em diante, o que as rotas
// de parcelamentos precisam.
import { buildPatch } from '../../db/patch.js';
import type { Tx } from '../../db/tx.js';
import type { IsoDate } from '../../lib/dates.js';
import { statementPaid } from '../shared/statements.js';
import { manualSharesColumn, type ManualShareRow } from '../split-rules/manual-shares.js';

/** `expense`: eu pago. `income`: uma pessoa me paga (BE-175). */
export type PlanType = 'expense' | 'income';

/** Plano não cancelado com o que a geração de parcelas precisa da conta (BE-087). */
export interface PlanToSyncRow {
  id: string;
  type: PlanType;
  /** Nulo no plano de receita (BE-175) e no que pago a uma pessoa sem dizer de onde sai (BE-177). */
  account_id: string | null;
  account_kind: string | null;
  /** Dia do vencimento: o combinado com a pessoa ou, sem ele, o da conta. */
  due_day: number | null;
  /** Quem me paga, no plano de receita, ou para quem vai o dinheiro, no de despesa (BE-177). */
  counterparty_person_id: string | null;
  category_id: string | null;
  split_rule_id: string | null;
  shares: ManualShareRow[];
  description: string;
  installment_amount_cents: number;
  /** Nulo = igual às outras (BE-130). */
  first_installment_amount_cents: number | null;
  installments_count: number;
  first_reference_month: IsoDate;
  purchase_date: IsoDate | null;
}

/** Planos não cancelados do workspace (ou só `planId`, se não cancelado), com a conta. */
export async function listPlansToSync(
  tx: Tx,
  workspaceId: string,
  planId?: string,
): Promise<PlanToSyncRow[]> {
  const { rows } = await tx.query<PlanToSyncRow>(
    `SELECT p.id, p.type::text AS type, p.account_id, a.kind::text AS account_kind,
            COALESCE(p.due_day, a.due_day) AS due_day, p.counterparty_person_id,
            p.category_id, p.split_rule_id, p.description, p.installment_amount_cents,
            p.first_installment_amount_cents, p.installments_count, p.first_reference_month, p.purchase_date,
            ${manualSharesColumn('installment_plan_shares', 'p.id')}
       FROM installment_plans p
       LEFT JOIN accounts a ON a.workspace_id = p.workspace_id AND a.id = p.account_id
      WHERE p.workspace_id = $1 AND p.cancelled_at IS NULL
        AND ($2::uuid IS NULL OR p.id = $2::uuid)
      ORDER BY p.created_at, p.id`,
    [workspaceId, planId ?? null],
  );
  return rows;
}

/** Ciclo que aceita parcela: as datas e o mês de referência. */
export interface CycleToSyncRow {
  id: string;
  reference_month: IsoDate;
  start_date: IsoDate;
  end_date: IsoDate;
}

/**
 * Ciclos que aceitam escrita (`open`/`planned`) do workspace, ou só `cycleId` se ele não está
 * fechado. Ciclo `closed` nunca entra (BE-087).
 */
export async function listCyclesToSync(
  tx: Tx,
  workspaceId: string,
  cycleId?: string,
): Promise<CycleToSyncRow[]> {
  const { rows } = await tx.query<CycleToSyncRow>(
    `SELECT id, reference_month, start_date, end_date
       FROM cycles
      WHERE workspace_id = $1 AND status <> 'closed'
        AND ($2::uuid IS NULL OR id = $2::uuid)
      ORDER BY reference_month`,
    [workspaceId, cycleId ?? null],
  );
  return rows;
}

/** Lançamento de parcela já gravado (não excluído). */
export interface InstallmentTxRow {
  id: string;
  installment_plan_id: string;
  installment_number: number;
  cycle_id: string;
  type: string;
  account_id: string | null;
  counterparty_person_id: string | null;
  category_id: string | null;
  split_rule_id: string | null;
  description: string;
  amount_cents: number;
  occurred_on: IsoDate;
  due_date: IsoDate | null;
  custom_dates: boolean;
}

/** Parcelas não excluídas dos planos dados nos ciclos dados, numa consulta só. */
export async function listInstallmentTransactions(
  tx: Tx,
  workspaceId: string,
  planIds: string[],
  cycleIds: string[],
): Promise<InstallmentTxRow[]> {
  if (planIds.length === 0 || cycleIds.length === 0) return [];
  const { rows } = await tx.query<InstallmentTxRow>(
    `SELECT id, installment_plan_id, installment_number, cycle_id, type::text AS type, account_id,
            counterparty_person_id, category_id, split_rule_id, description, amount_cents, occurred_on, due_date,
            custom_dates
       FROM transactions
      WHERE workspace_id = $1 AND deleted_at IS NULL
        AND installment_plan_id = ANY($2::uuid[]) AND cycle_id = ANY($3::uuid[])
      ORDER BY installment_plan_id, installment_number`,
    [workspaceId, planIds, cycleIds],
  );
  return rows;
}

/** Campos de um lançamento de parcela que a geração controla. */
export interface InstallmentFields {
  cycle_id: string;
  type: PlanType;
  account_id: string | null;
  counterparty_person_id: string | null;
  category_id: string | null;
  split_rule_id: string | null;
  description: string;
  amount_cents: number;
  installment_plan_id: string;
  installment_number: number;
  occurred_on: IsoDate;
  due_date: IsoDate | null;
  /** Vencimento ajustado pelo usuário (BE-158). */
  custom_dates: boolean;
}

/**
 * Grava a parcela como despesa ou receita pendente (`settled_at` nulo), criada pelo usuário da requisição.
 * Se a parcela `(plano, número)` já existe (não excluída), nada muda e devolve `undefined`.
 */
export async function insertInstallment(
  tx: Tx,
  workspaceId: string,
  f: InstallmentFields,
): Promise<string | undefined> {
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO transactions (workspace_id, cycle_id, account_id, category_id, split_rule_id,
                               description, amount_cents, installment_plan_id, installment_number,
                               occurred_on, due_date, custom_dates, type, counterparty_person_id,
                               created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, current_app_user())
     ON CONFLICT (installment_plan_id, installment_number) WHERE deleted_at IS NULL DO NOTHING
     RETURNING id`,
    [
      workspaceId,
      f.cycle_id,
      f.account_id,
      f.category_id,
      f.split_rule_id,
      f.description,
      f.amount_cents,
      f.installment_plan_id,
      f.installment_number,
      f.occurred_on,
      f.due_date,
      f.custom_dates,
      f.type,
      f.counterparty_person_id,
    ],
  );
  return rows[0]?.id;
}

/** Atualiza os campos controlados pela geração (nunca `notes`, `settled_at` nem o número). */
export async function updateInstallment(
  tx: Tx,
  workspaceId: string,
  transactionId: string,
  f: InstallmentFields,
): Promise<void> {
  await tx.query(
    `UPDATE transactions
        SET type = $11, counterparty_person_id = $12, account_id = $3, category_id = $4, split_rule_id = $5,
            description = $6, amount_cents = $7, occurred_on = $8, due_date = $9,
            custom_dates = $10
      WHERE workspace_id = $1 AND id = $2`,
    [
      workspaceId,
      transactionId,
      f.account_id,
      f.category_id,
      f.split_rule_id,
      f.description,
      f.amount_cents,
      f.occurred_on,
      f.due_date,
      f.custom_dates,
      f.type,
      f.counterparty_person_id,
    ],
  );
}

/** Exclusão suave dos lançamentos dados. */
export async function softDeleteTransactions(
  tx: Tx,
  workspaceId: string,
  transactionIds: string[],
): Promise<void> {
  if (transactionIds.length === 0) return;
  await tx.query(
    `UPDATE transactions SET deleted_at = now()
      WHERE workspace_id = $1 AND id = ANY($2::uuid[]) AND deleted_at IS NULL`,
    [workspaceId, transactionIds],
  );
}

/** Resumo de um plano para o detalhe da parcela (BE-072), cancelado ou não. */
export interface InstallmentPlanSummaryRow {
  id: string;
  description: string;
  installments_count: number;
  installment_amount_cents: number;
}

export async function findInstallmentPlanSummary(
  tx: Tx,
  workspaceId: string,
  planId: string,
): Promise<InstallmentPlanSummaryRow | undefined> {
  const { rows } = await tx.query<InstallmentPlanSummaryRow>(
    `SELECT id, description, installments_count::int AS installments_count,
            installment_amount_cents::int8 AS installment_amount_cents
       FROM installment_plans
      WHERE workspace_id = $1 AND id = $2`,
    [workspaceId, planId],
  );
  return rows[0];
}

/** Plano gravado, com o nome da conta e a minha proporção na divisão (`plan_self_ratio`). */
export interface PlanRow {
  id: string;
  type: PlanType;
  description: string;
  account_id: string | null;
  account_name: string | null;
  counterparty_person_id: string | null;
  counterparty_person_name: string | null;
  due_day: number | null;
  category_id: string | null;
  split_rule_id: string | null;
  shares: ManualShareRow[];
  installment_amount_cents: number;
  /** Nulo = igual às outras (BE-130). */
  first_installment_amount_cents: number | null;
  installments_count: number;
  first_reference_month: IsoDate;
  total_amount_cents: number | null;
  purchase_date: IsoDate | null;
  cancelled_at: Date | null;
  /** `numeric` do PostgreSQL, como texto (`'0.6000'`). */
  my_ratio: string;
}

const PLAN_COLUMNS = `p.id, p.type::text AS type, p.description, p.account_id, a.name AS account_name,
       p.counterparty_person_id, cp.name AS counterparty_person_name, p.due_day, p.category_id,
       p.split_rule_id, p.installment_amount_cents::int8 AS installment_amount_cents,
       p.first_installment_amount_cents::int8 AS first_installment_amount_cents,
       p.installments_count::int AS installments_count, p.first_reference_month,
       p.total_amount_cents::int8 AS total_amount_cents, p.purchase_date, p.cancelled_at,
       plan_self_ratio(p.id)::text AS my_ratio,
       ${manualSharesColumn('installment_plan_shares', 'p.id')}`;

const PLAN_FROM = `FROM installment_plans p
       LEFT JOIN accounts a ON a.workspace_id = p.workspace_id AND a.id = p.account_id
       LEFT JOIN people cp ON cp.workspace_id = p.workspace_id AND cp.id = p.counterparty_person_id`;

/**
 * Um plano do workspace (cancelado ou não, mas não excluído), com a conta e a minha proporção.
 * `forUpdate` trava a linha do plano até o fim da transação (BE-083).
 */
export async function findPlan(
  tx: Tx,
  workspaceId: string,
  planId: string,
  opts: { forUpdate?: boolean } = {},
): Promise<PlanRow | undefined> {
  const { rows } = await tx.query<PlanRow>(
    `SELECT ${PLAN_COLUMNS}
     ${PLAN_FROM}
      WHERE p.workspace_id = $1 AND p.id = $2 AND p.deleted_at IS NULL${opts.forUpdate ? '\n        FOR UPDATE OF p' : ''}`,
    [workspaceId, planId],
  );
  return rows[0];
}

/**
 * Planos de um tipo (todos os estados, menos os excluídos), opcionalmente de uma conta, na ordem da tabela de
 * Prestações: os que terminam antes primeiro, depois pela descrição.
 */
export async function listPlans(
  tx: Tx,
  workspaceId: string,
  type: PlanType,
  accountId?: string,
): Promise<PlanRow[]> {
  const { rows } = await tx.query<PlanRow>(
    `SELECT ${PLAN_COLUMNS}
     ${PLAN_FROM}
      WHERE p.workspace_id = $1 AND p.type = $3 AND p.deleted_at IS NULL
        AND ($2::uuid IS NULL OR p.account_id = $2::uuid)
      ORDER BY p.first_reference_month + (p.installments_count - 1) * interval '1 month',
               p.description, p.id`,
    [workspaceId, accountId ?? null, type],
  );
  return rows;
}

export interface InsertPlanFields {
  id: string | undefined;
  type: PlanType;
  description: string;
  account_id: string | null;
  counterparty_person_id: string | null;
  due_day: number | null;
  category_id: string | null;
  split_rule_id: string | null;
  installment_amount_cents: number;
  /** Nulo = igual às outras (BE-130). */
  first_installment_amount_cents: number | null;
  installments_count: number;
  first_reference_month: IsoDate;
  total_amount_cents: number | null;
  purchase_date: IsoDate | null;
}

/**
 * Grava o plano (`id` do cliente ou gerado) e devolve o `id`. `id` repetido lança
 * `23505 installment_plans_pkey` (`409 DUPLICATE_ID`).
 */
export async function insertPlan(
  tx: Tx,
  workspaceId: string,
  f: InsertPlanFields,
): Promise<string> {
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO installment_plans (id, workspace_id, account_id, category_id, split_rule_id,
                                    description, installment_amount_cents, installments_count,
                                    first_reference_month, total_amount_cents, purchase_date,
                                    first_installment_amount_cents, type,
                                    counterparty_person_id, due_day)
     VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12,
             $13, $14, $15)
     RETURNING id`,
    [
      f.id ?? null,
      workspaceId,
      f.account_id,
      f.category_id,
      f.split_rule_id,
      f.description,
      f.installment_amount_cents,
      f.installments_count,
      f.first_reference_month,
      f.total_amount_cents,
      f.purchase_date,
      f.first_installment_amount_cents,
      f.type,
      f.counterparty_person_id,
      f.due_day,
    ],
  );
  return rows[0]!.id;
}

/** Parcela já gerada de um plano, com a situação de pagamento (BE-082). */
export interface PlanInstallmentRow {
  id: string;
  installment_number: number;
  cycle_id: string;
  is_settled: boolean;
}

/**
 * Parcelas não excluídas do plano. Pago: no cartão com fatura, a fatura está quitada; senão,
 * `settled_at` (o mesmo critério de `GET {ws}/transactions`).
 */
export async function listPlanInstallments(
  tx: Tx,
  workspaceId: string,
  planId: string,
): Promise<PlanInstallmentRow[]> {
  const { rows } = await tx.query<PlanInstallmentRow>(
    `SELECT t.id, t.installment_number::int AS installment_number, t.cycle_id,
            CASE WHEN st.id IS NOT NULL THEN ${statementPaid('st')}
                 ELSE t.settled_at IS NOT NULL END AS is_settled
       FROM transactions t
       LEFT JOIN accounts a ON a.id = t.account_id
       LEFT JOIN account_statements st
              ON a.kind = 'credit_card' AND st.account_id = t.account_id AND st.cycle_id = t.cycle_id
      WHERE t.workspace_id = $1 AND t.installment_plan_id = $2 AND t.deleted_at IS NULL
      ORDER BY t.installment_number`,
    [workspaceId, planId],
  );
  return rows;
}

/** Mês de referência e situação de cada ciclo do workspace (BE-082). */
export async function listCycleMonths(
  tx: Tx,
  workspaceId: string,
): Promise<{ reference_month: IsoDate; status: 'planned' | 'open' | 'closed' }[]> {
  const { rows } = await tx.query<{
    reference_month: IsoDate;
    status: 'planned' | 'open' | 'closed';
  }>(
    `SELECT reference_month, status::text AS status
       FROM cycles WHERE workspace_id = $1 ORDER BY reference_month`,
    [workspaceId],
  );
  return rows;
}

/** Colunas do plano que o `PATCH` (BE-083) pode mudar. */
export interface PlanPatchFields {
  description?: string | undefined;
  account_id?: string | null | undefined;
  counterparty_person_id?: string | null | undefined;
  due_day?: number | null | undefined;
  category_id?: string | null | undefined;
  split_rule_id?: string | null | undefined;
  installment_amount_cents?: number | undefined;
  first_installment_amount_cents?: number | null | undefined;
  installments_count?: number | undefined;
  first_reference_month?: IsoDate | undefined;
  total_amount_cents?: number | null | undefined;
  purchase_date?: IsoDate | null | undefined;
}

/** Grava só os campos enviados; nada enviado, nada muda. */
export async function updatePlan(
  tx: Tx,
  workspaceId: string,
  planId: string,
  fields: PlanPatchFields,
): Promise<void> {
  const patch = buildPatch({ ...fields }, 3);
  if (!patch) return;
  await tx.query(`UPDATE installment_plans SET ${patch.set} WHERE workspace_id = $1 AND id = $2`, [
    workspaceId,
    planId,
    ...patch.values,
  ]);
}

/** Números das parcelas do plano (não excluídas) que estão em ciclos fechados (BE-083). */
export async function listClosedInstallmentNumbers(
  tx: Tx,
  workspaceId: string,
  planId: string,
): Promise<number[]> {
  const { rows } = await tx.query<{ n: number }>(
    `SELECT t.installment_number::int AS n
       FROM transactions t
       JOIN cycles c ON c.workspace_id = t.workspace_id AND c.id = t.cycle_id
      WHERE t.workspace_id = $1 AND t.installment_plan_id = $2 AND t.deleted_at IS NULL
        AND c.status = 'closed'`,
    [workspaceId, planId],
  );
  return rows.map((r) => r.n);
}

/** Marca o plano como cancelado (quitado antecipadamente) agora (BE-084). */
export async function cancelPlan(tx: Tx, workspaceId: string, planId: string): Promise<void> {
  await tx.query(
    `UPDATE installment_plans SET cancelled_at = now() WHERE workspace_id = $1 AND id = $2`,
    [workspaceId, planId],
  );
}

/**
 * Exclui (suave) as parcelas do plano em ciclos não fechados com `reference_month ≥ from`. A
 * parcela é do mês do ciclo em que está, não do `occurred_on`. Devolve quantas excluiu.
 */
export async function softDeleteInstallmentsFrom(
  tx: Tx,
  workspaceId: string,
  planId: string,
  from: IsoDate,
): Promise<number> {
  const { rowCount } = await tx.query(
    `UPDATE transactions t SET deleted_at = now()
       FROM cycles c
      WHERE c.workspace_id = t.workspace_id AND c.id = t.cycle_id
        AND t.workspace_id = $1 AND t.installment_plan_id = $2 AND t.deleted_at IS NULL
        AND c.status <> 'closed' AND c.reference_month >= $3::date`,
    [workspaceId, planId, from],
  );
  return rowCount ?? 0;
}

/**
 * Ciclos em que o plano tem parcela, do mais antigo ao mais novo (BE-178). Trava os ciclos, como
 * `assertCycleWritable`: um fechamento ao mesmo tempo espera a exclusão terminar.
 */
export async function lockPlanCycles(
  tx: Tx,
  workspaceId: string,
  planId: string,
): Promise<{ id: string; label: string; status: 'planned' | 'open' | 'closed' }[]> {
  const { rows } = await tx.query<{
    id: string;
    label: string;
    status: 'planned' | 'open' | 'closed';
  }>(
    `SELECT c.id, c.label, c.status::text AS status
       FROM cycles c
      WHERE c.workspace_id = $1
        AND EXISTS (SELECT 1 FROM transactions t
                     WHERE t.workspace_id = $1 AND t.cycle_id = c.id
                       AND t.installment_plan_id = $2 AND t.deleted_at IS NULL)
      ORDER BY c.reference_month
        FOR SHARE OF c`,
    [workspaceId, planId],
  );
  return rows;
}

/** Exclui (suave) o plano e todas as parcelas dele (BE-178). O excluído é também cancelado. */
export async function softDeletePlan(tx: Tx, workspaceId: string, planId: string): Promise<void> {
  await tx.query(
    `UPDATE transactions SET deleted_at = now()
      WHERE workspace_id = $1 AND installment_plan_id = $2 AND deleted_at IS NULL`,
    [workspaceId, planId],
  );
  await tx.query(
    `UPDATE installment_plans
        SET deleted_at = now(), cancelled_at = COALESCE(cancelled_at, now())
      WHERE workspace_id = $1 AND id = $2`,
    [workspaceId, planId],
  );
}

/** Um mês da projeção de término (BE-085). */
export interface ProjectionRow {
  month: IsoDate;
  total_cents: number;
  my_cents: number;
  ending_cents: number;
  my_ending_cents: number;
  ending_count: number;
}

/**
 * Projeção de término: para cada um dos `months` meses a partir de `from`, a soma das parcelas
 * que caem no mês e das que terminam nele, no total e na minha parte (`plan_self_ratio`). Planos
 * cancelados e os que uma pessoa me paga (BE-175) ficam de fora. Mês sem plano vem com zeros.
 */
export async function projection(
  tx: Tx,
  workspaceId: string,
  from: IsoDate,
  months: number,
): Promise<ProjectionRow[]> {
  const { rows } = await tx.query<ProjectionRow>(
    `WITH months AS (
       SELECT generate_series($2::date, $2::date + ($3::int - 1) * interval '1 month',
                              interval '1 month')::date AS m
     ), plans AS (
       SELECT p.installment_amount_cents AS amt,
              COALESCE(p.first_installment_amount_cents, p.installment_amount_cents) AS first_amt,
              p.first_reference_month AS first_m,
              (p.first_reference_month + (p.installments_count - 1) * interval '1 month')::date
                AS last_m,
              plan_self_ratio(p.id) AS my_ratio
         FROM installment_plans p
        WHERE p.workspace_id = $1 AND p.cancelled_at IS NULL AND p.type = 'expense'
     ), due AS (
       SELECT m.m, p.last_m, p.my_ratio, CASE WHEN m.m = p.first_m THEN p.first_amt ELSE p.amt END AS amt
         FROM months m LEFT JOIN plans p ON m.m BETWEEN p.first_m AND p.last_m
     )
     SELECT m AS month,
            COALESCE(SUM(amt), 0)::int8 AS total_cents,
            COALESCE(round(SUM(amt * my_ratio)), 0)::int8 AS my_cents,
            COALESCE(SUM(amt) FILTER (WHERE last_m = m), 0)::int8 AS ending_cents,
            COALESCE(round(SUM(amt * my_ratio) FILTER (WHERE last_m = m)), 0)::int8
              AS my_ending_cents,
            (count(*) FILTER (WHERE last_m = m))::int AS ending_count
       FROM due
      GROUP BY m
      ORDER BY m`,
    [workspaceId, from, months],
  );
  return rows;
}

/** Saldo devedor com um credor no mês (BE-086): uma conta ou uma pessoa (BE-177). */
export interface ByAccountRow {
  account_id: string | null;
  account_name: string | null;
  kind: string | null;
  person_id: string | null;
  person_name: string | null;
  plans_count: number;
  outstanding_cents: number;
  monthly_cents: number;
  my_outstanding_cents: number;
}

/**
 * "Pra quitar" e "por mês" de cada credor, sobre os planos ativos no mês (`installment_status`). Se o
 * plano vai para uma pessoa, o credor é ela, e não a conta de onde o dinheiro sai.
 * `maxRemaining` conta só os planos com até N parcelas restantes depois da atual.
 */
export async function outstandingByAccount(
  tx: Tx,
  workspaceId: string,
  month: IsoDate,
  maxRemaining: number | undefined,
): Promise<ByAccountRow[]> {
  const { rows } = await tx.query<ByAccountRow>(
    `SELECT a.id AS account_id, a.name AS account_name, a.kind::text AS kind,
            cp.id AS person_id, cp.name AS person_name,
            count(*)::int AS plans_count,
            SUM(s.outstanding_cents)::int8 AS outstanding_cents,
            SUM(CASE WHEN s.current_number = 1
                     THEN COALESCE(p.first_installment_amount_cents, p.installment_amount_cents)
                     ELSE p.installment_amount_cents END)::int8 AS monthly_cents,
            round(SUM(s.outstanding_cents * s.my_ratio))::int8 AS my_outstanding_cents
       FROM installment_status($1, $2::date) s
       JOIN installment_plans p ON p.id = s.plan_id
       LEFT JOIN people cp ON cp.workspace_id = p.workspace_id AND cp.id = p.counterparty_person_id
       LEFT JOIN accounts a ON a.workspace_id = p.workspace_id AND a.id = p.account_id
                           AND p.counterparty_person_id IS NULL
      WHERE p.type = 'expense' AND ($3::int IS NULL OR s.remaining <= $3::int)
      GROUP BY a.id, a.name, a.kind, cp.id, cp.name
      ORDER BY outstanding_cents DESC, COALESCE(cp.name, a.name), a.id, cp.id`,
    [workspaceId, month, maxRemaining ?? null],
  );
  return rows;
}
