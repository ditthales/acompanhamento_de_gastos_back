// Só SQL. Funções pequenas, nomeadas pelo que fazem.
// BE-094 criou o que a aplicação de recorrentes (`apply.ts`) precisa; BE-091 em diante, o que as
// rotas de recorrentes precisam.
import type { Tx } from '../../db/tx.js';
import type { IsoDate } from '../../lib/dates.js';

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
            r.split_rule_id, r.day_of_month,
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
  day_of_month: number | null;
  starts_on_month: IsoDate;
  ends_on_month: IsoDate | null;
  archived_at: Date | null;
}

const TEMPLATE_COLUMNS = `id, type::text AS type, description, amount_cents::int8 AS amount_cents,
       account_id, category_id, counterparty_person_id, split_rule_id,
       day_of_month::int AS day_of_month, starts_on_month, ends_on_month, archived_at`;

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
