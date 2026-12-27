// Só SQL. Funções pequenas, nomeadas pelo que fazem.
import { readInBatches } from '../../db/cursor.js';
import type { Tx } from '../../db/tx.js';

/**
 * Tabelas do espaço que vão no JSON, na ordem do arquivo. Um teste compara a lista com as tabelas que
 * têm `workspace_id` no banco: tabela nova precisa entrar aqui (e, se mudar o formato de uma que já
 * existe, subir o `SCHEMA_VERSION`). Nenhuma tem senha, token ou e-mail.
 */
export const EXPORTED_TABLES = [
  'workspace_members',
  'people',
  'accounts',
  'categories',
  'cycles',
  'account_statements',
  'split_rules',
  'split_rule_participants',
  'installment_plans',
  'installment_plan_shares',
  'recurring_templates',
  'recurring_template_shares',
  'transactions',
  'transaction_shares',
  'settlements',
  'balance_carryovers',
  'person_cycle_agreements',
  'budgets',
  'budget_closures',
  'goals',
  'goal_cycle_plans',
  'goal_movements',
  'prepaid_cards',
  'prepaid_movements',
  'prepaid_card_shares',
  'audit_log',
] as const;

export interface ExportHeader {
  name: string;
  /** O espaço, já em JSON. */
  workspace: string;
  /** Hoje, no fuso de quem exporta. */
  today: string;
  exported_at: Date;
}

export async function findExportHeader(tx: Tx, workspaceId: string): Promise<ExportHeader> {
  const { rows } = await tx.query<ExportHeader>(
    `SELECT w.name, row_to_json(w)::text AS workspace, now() AS exported_at,
            to_char(now() AT TIME ZONE u.timezone, 'YYYY-MM-DD') AS today
       FROM workspaces w, users u
      WHERE w.id = $1 AND u.id = current_app_user()`,
    [workspaceId],
  );
  return rows[0]!;
}

/** As linhas da tabela no espaço, cada uma já em JSON. Inclui arquivadas e excluídas. */
export const readTable = (tx: Tx, table: (typeof EXPORTED_TABLES)[number], workspaceId: string) =>
  readInBatches<{ row: string }>(
    tx,
    `SELECT row_to_json(t)::text AS row FROM ${table} t WHERE t.workspace_id = $1`,
    [workspaceId],
  );

export interface TransactionRow {
  cycle: string;
  occurred_on: string;
  type: 'expense' | 'income';
  description: string;
  category: string | null;
  account: string | null;
  installment: string | null;
  amount_cents: number;
  my_amount_cents: number;
  shares: { name: string; amount_cents: number }[] | null;
  paid_by: string | null;
  counterparty: string | null;
  due_date: string | null;
  settled_on: string | null;
  notes: string | null;
}

/** Lançamentos não excluídos, com nomes no lugar dos ids, do ciclo mais antigo ao mais novo. */
export const readTransactions = (tx: Tx, workspaceId: string) =>
  readInBatches<TransactionRow>(
    tx,
    `SELECT c.label AS cycle, t.occurred_on, t.type::text AS type, t.description,
            cat.name AS category, a.name AS account,
            t.installment_number || ' de ' || ip.installments_count AS installment,
            t.amount_cents, t.my_amount_cents::bigint AS my_amount_cents,
            (SELECT json_agg(json_build_object('name', p.name, 'amount_cents', sh.amount_cents)
                             ORDER BY p.name)
               FROM transaction_shares sh JOIN people p ON p.id = sh.person_id
              WHERE sh.transaction_id = t.id) AS shares,
            payer.name AS paid_by, cp.name AS counterparty, t.due_date,
            (t.settled_at AT TIME ZONE u.timezone)::date AS settled_on, t.notes
       FROM transactions_effective t
       JOIN cycles c ON c.id = t.cycle_id
       JOIN users u ON u.id = current_app_user()
       LEFT JOIN categories cat ON cat.id = t.category_id
       LEFT JOIN accounts a ON a.id = t.account_id
       LEFT JOIN installment_plans ip ON ip.id = t.installment_plan_id
       LEFT JOIN people payer ON payer.id = t.paid_by_person_id
       LEFT JOIN people cp ON cp.id = t.counterparty_person_id
      WHERE t.workspace_id = $1
      ORDER BY c.reference_month, t.occurred_on, t.created_at, t.id`,
    [workspaceId],
  );
