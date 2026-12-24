// Só SQL. Funções pequenas, nomeadas pelo que fazem.
// BE-094 criou o que a aplicação de recorrentes (`apply.ts`) precisa; BE-091 em diante, o que as
// rotas de recorrentes precisam.
import type { Tx } from '../../db/tx.js';
import { buildPatch } from '../../db/patch.js';
import type { IsoDate } from '../../lib/dates.js';
import { statementPaid } from '../shared/statements.js';
import { manualSharesColumn, type ManualShareRow } from '../split-rules/manual-shares.js';

/** Modelo recorrente que deve gerar lançamento no ciclo, com as datas do ciclo (BE-094). */
export interface TemplateToApplyRow {
  id: string;
  type: 'expense' | 'income';
  description: string;
  amount_cents: number;
  account_id: string | null;
  account_kind: string | null;
  category_id: string | null;
  counterparty_person_id: string | null;
  split_rule_id: string | null;
  shares: ManualShareRow[];
  day_of_month: number | null;
  cycle_start_date: IsoDate;
  cycle_end_date: IsoDate;
}

/**
 * Modelos não arquivados cujo intervalo (`starts_on_month` a `ends_on_month`) contém o mês do
 * ciclo e que ainda não têm lançamento nele, **contando os excluídos** (item apagado não volta).
 * Ciclo `closed` (ou de outro workspace) não devolve nada. `templateId` restringe a um modelo.
 */
export async function listTemplatesToApply(
  tx: Tx,
  workspaceId: string,
  cycleId: string,
  templateId?: string,
): Promise<TemplateToApplyRow[]> {
  const { rows } = await tx.query<TemplateToApplyRow>(
    `SELECT r.id, r.type::text AS type, r.description, r.amount_cents, r.account_id,
            a.kind::text AS account_kind, r.category_id, r.counterparty_person_id,
            r.split_rule_id, ${manualSharesColumn('recurring_template_shares', 'r.id')},
            r.day_of_month,
            c.start_date AS cycle_start_date, c.end_date AS cycle_end_date
       FROM recurring_templates r
       JOIN cycles c ON c.workspace_id = r.workspace_id AND c.id = $2
       LEFT JOIN accounts a ON a.workspace_id = r.workspace_id AND a.id = r.account_id
      WHERE r.workspace_id = $1
        AND ($3::uuid IS NULL OR r.id = $3::uuid)
        AND r.archived_at IS NULL
        AND c.status <> 'closed'
        AND r.starts_on_month <= c.reference_month
        AND (r.ends_on_month IS NULL OR c.reference_month <= r.ends_on_month)
        AND NOT EXISTS (SELECT 1 FROM transactions t
                         WHERE t.recurring_template_id = r.id AND t.cycle_id = c.id)
      ORDER BY r.created_at, r.id`,
    [workspaceId, cycleId, templateId ?? null],
  );
  return rows;
}

/** Campos do lançamento gerado por um modelo recorrente. */
export interface RecurringTxFields {
  cycle_id: string;
  type: 'expense' | 'income';
  description: string;
  amount_cents: number;
  account_id: string | null;
  category_id: string | null;
  counterparty_person_id: string | null;
  split_rule_id: string | null;
  recurring_template_id: string;
  occurred_on: IsoDate;
  due_date: IsoDate | null;
}

/**
 * Grava o lançamento do modelo no ciclo, pendente (`settled_at` nulo) e criado pelo usuário da
 * requisição. Se o modelo já tem lançamento no ciclo (mesmo excluído), o índice
 * `transactions_recurring_once` barra e devolve `undefined`.
 */
export async function insertRecurringTransaction(
  tx: Tx,
  workspaceId: string,
  f: RecurringTxFields,
): Promise<string | undefined> {
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO transactions (workspace_id, cycle_id, type, description, amount_cents, account_id,
                               category_id, counterparty_person_id, split_rule_id,
                               recurring_template_id, occurred_on, due_date, created_by)
     VALUES ($1, $2, $3::entry_type, $4, $5, $6, $7, $8, $9, $10, $11, $12, current_app_user())
     ON CONFLICT (recurring_template_id, cycle_id) WHERE recurring_template_id IS NOT NULL
       DO NOTHING
     RETURNING id`,
    [
      workspaceId,
      f.cycle_id,
      f.type,
      f.description,
      f.amount_cents,
      f.account_id,
      f.category_id,
      f.counterparty_person_id,
      f.split_rule_id,
      f.recurring_template_id,
      f.occurred_on,
      f.due_date,
    ],
  );
  return rows[0]?.id;
}

/** Modelo recorrente gravado (BE-090 a BE-093). */
export interface TemplateRow {
  id: string;
  type: 'expense' | 'income';
  description: string;
  amount_cents: number;
  account_id: string | null;
  category_id: string | null;
  counterparty_person_id: string | null;
  split_rule_id: string | null;
  shares: ManualShareRow[];
  day_of_month: number | null;
  starts_on_month: IsoDate;
  ends_on_month: IsoDate | null;
  archived_at: Date | null;
}

const TEMPLATE_COLUMNS = `id, type::text AS type, description, amount_cents::int8 AS amount_cents,
       account_id, category_id, counterparty_person_id, split_rule_id,
       day_of_month::int AS day_of_month, starts_on_month, ends_on_month, archived_at,
       ${manualSharesColumn('recurring_template_shares', 'recurring_templates.id')}`;

/** Um modelo do workspace (arquivado ou não). `forUpdate` trava a linha. */
export async function findTemplate(
  tx: Tx,
  workspaceId: string,
  templateId: string,
  opts: { forUpdate?: boolean } = {},
): Promise<TemplateRow | undefined> {
  const { rows } = await tx.query<TemplateRow>(
    `SELECT ${TEMPLATE_COLUMNS}
       FROM recurring_templates
      WHERE workspace_id = $1 AND id = $2${opts.forUpdate ? ' FOR UPDATE' : ''}`,
    [workspaceId, templateId],
  );
  return rows[0];
}

export interface InsertTemplateFields {
  id: string | undefined;
  type: 'expense' | 'income';
  description: string;
  amount_cents: number;
  account_id: string | null;
  category_id: string | null;
  counterparty_person_id: string | null;
  split_rule_id: string | null;
  day_of_month: number | null;
  starts_on_month: IsoDate;
  ends_on_month: IsoDate | null;
}

/**
 * Grava o modelo (`id` do cliente ou gerado) e devolve o `id`. `id` repetido lança
 * `23505 recurring_templates_pkey` (`409 DUPLICATE_ID`).
 */
export async function insertTemplate(
  tx: Tx,
  workspaceId: string,
  f: InsertTemplateFields,
): Promise<string> {
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO recurring_templates (id, workspace_id, type, description, amount_cents,
                                      account_id, category_id, counterparty_person_id,
                                      split_rule_id, day_of_month, starts_on_month, ends_on_month)
     VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, $3::entry_type, $4, $5, $6, $7, $8, $9,
             $10, $11, $12)
     RETURNING id`,
    [
      f.id ?? null,
      workspaceId,
      f.type,
      f.description,
      f.amount_cents,
      f.account_id,
      f.category_id,
      f.counterparty_person_id,
      f.split_rule_id,
      f.day_of_month,
      f.starts_on_month,
      f.ends_on_month,
    ],
  );
  return rows[0]!.id;
}

/** Ids dos ciclos que aceitam escrita (`open`/`planned`), em ordem de mês. */
export async function listWritableCycleIds(tx: Tx, workspaceId: string): Promise<string[]> {
  const { rows } = await tx.query<{ id: string }>(
    `SELECT id FROM cycles WHERE workspace_id = $1 AND status <> 'closed' ORDER BY reference_month`,
    [workspaceId],
  );
  return rows.map((r) => r.id);
}

/**
 * Modelos do workspace: receitas primeiro (o enum é `expense, income`, então `type DESC`), depois
 * por `day_of_month` (sem dia no fim) e pela descrição. Arquivados só com `includeArchived`.
 */
export async function listTemplates(
  tx: Tx,
  workspaceId: string,
  opts: { includeArchived: boolean },
): Promise<TemplateRow[]> {
  const { rows } = await tx.query<TemplateRow>(
    `SELECT ${TEMPLATE_COLUMNS}
       FROM recurring_templates
      WHERE workspace_id = $1 AND ($2 OR archived_at IS NULL)
      ORDER BY type DESC, day_of_month NULLS LAST, lower(description), id`,
    [workspaceId, opts.includeArchived],
  );
  return rows;
}

/** Colunas editáveis do modelo (BE-092). `archived_at` só vai a `null` (desarquivar). */
export interface TemplatePatch {
  type?: 'expense' | 'income' | undefined;
  description?: string | undefined;
  amount_cents?: number | undefined;
  account_id?: string | null | undefined;
  category_id?: string | null | undefined;
  counterparty_person_id?: string | null | undefined;
  split_rule_id?: string | null | undefined;
  day_of_month?: number | null | undefined;
  starts_on_month?: IsoDate | undefined;
  ends_on_month?: IsoDate | null | undefined;
  archived_at?: null | undefined;
}

/** `UPDATE` parcial do modelo: só as colunas enviadas mudam. Nada enviado: nada roda. */
export async function updateTemplate(
  tx: Tx,
  workspaceId: string,
  templateId: string,
  patch: TemplatePatch,
): Promise<void> {
  const p = buildPatch({ ...patch }, 3);
  if (!p) return;
  // `type` é enum: o texto precisa de cast.
  const set = p.set.replace(/\btype = (\$\d+)/, 'type = $1::entry_type');
  await tx.query(`UPDATE recurring_templates SET ${set} WHERE workspace_id = $1 AND id = $2`, [
    workspaceId,
    templateId,
    ...p.values,
  ]);
}

/** Lançamento pendente de um modelo num ciclo não fechado, com as datas do ciclo (BE-092). */
export interface PendingRecurringRow {
  id: string;
  cycle_start_date: IsoDate;
  cycle_end_date: IsoDate;
  occurred_on: IsoDate;
  due_date: IsoDate | null;
  /** Vencimento ajustado pelo usuário (BE-158). */
  custom_dates: boolean;
  type: 'expense' | 'income';
  amount_cents: number;
  split_rule_id: string | null;
  /** Valor ou divisão ajustados pelo usuário (BE-173). */
  custom_amount: boolean;
}

/**
 * Lançamentos do modelo ainda **pendentes** em ciclos não fechados, travados para atualização.
 * Pendente: no cartão, a fatura do ciclo não está quitada; fora dele, o próprio item não está pago.
 * Excluídos ficam de fora.
 */
export async function listPendingRecurringTransactions(
  tx: Tx,
  workspaceId: string,
  templateId: string,
): Promise<PendingRecurringRow[]> {
  const { rows } = await tx.query<PendingRecurringRow>(
    `SELECT t.id, c.start_date AS cycle_start_date, c.end_date AS cycle_end_date,
            t.occurred_on, t.due_date, t.custom_dates, t.type::text AS type,
            t.amount_cents::int8 AS amount_cents, t.split_rule_id, t.custom_amount
       FROM transactions t
       JOIN cycles c ON c.workspace_id = t.workspace_id AND c.id = t.cycle_id
       LEFT JOIN accounts a ON a.workspace_id = t.workspace_id AND a.id = t.account_id
       LEFT JOIN account_statements st
              ON a.kind = 'credit_card' AND st.account_id = t.account_id AND st.cycle_id = t.cycle_id
      WHERE t.workspace_id = $1 AND t.recurring_template_id = $2 AND t.deleted_at IS NULL
        AND c.status <> 'closed'
        AND NOT CASE WHEN a.kind = 'credit_card' THEN COALESCE(${statementPaid('st')}, false)
                     ELSE t.settled_at IS NOT NULL END
      ORDER BY c.reference_month, t.id
      FOR UPDATE OF t`,
    [workspaceId, templateId],
  );
  return rows;
}

/** Campos que o modelo impõe ao lançamento pendente (BE-092). */
export interface RecurringTxUpdate {
  type: 'expense' | 'income';
  description: string;
  amount_cents: number;
  account_id: string | null;
  category_id: string | null;
  counterparty_person_id: string | null;
  split_rule_id: string | null;
  occurred_on: IsoDate;
  due_date: IsoDate | null;
  custom_dates: boolean;
  custom_amount: boolean;
}

export async function updateRecurringTransaction(
  tx: Tx,
  workspaceId: string,
  transactionId: string,
  f: RecurringTxUpdate,
): Promise<void> {
  await tx.query(
    `UPDATE transactions
        SET type = $3::entry_type, description = $4, amount_cents = $5, account_id = $6,
            category_id = $7, counterparty_person_id = $8, split_rule_id = $9,
            occurred_on = $10, due_date = $11, custom_dates = $12, custom_amount = $13
      WHERE workspace_id = $1 AND id = $2`,
    [
      workspaceId,
      transactionId,
      f.type,
      f.description,
      f.amount_cents,
      f.account_id,
      f.category_id,
      f.counterparty_person_id,
      f.split_rule_id,
      f.occurred_on,
      f.due_date,
      f.custom_dates,
      f.custom_amount,
    ],
  );
}

/**
 * Arquiva o modelo (BE-093). Devolve se ele existe no workspace (já arquivado conta: a data
 * original fica).
 */
export async function archiveTemplate(
  tx: Tx,
  workspaceId: string,
  templateId: string,
): Promise<boolean> {
  const { rowCount } = await tx.query(
    `UPDATE recurring_templates SET archived_at = COALESCE(archived_at, now())
      WHERE workspace_id = $1 AND id = $2`,
    [workspaceId, templateId],
  );
  return rowCount === 1;
}
