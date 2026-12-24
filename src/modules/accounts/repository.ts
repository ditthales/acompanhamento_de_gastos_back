// Só SQL. Funções pequenas, nomeadas pelo que fazem.
import { buildPatch } from '../../db/patch.js';
import type { Tx } from '../../db/tx.js';
import { activeInstallmentPlansWhere, activeRecurringWhere } from '../shared/active.js';
import type { AccountKindValue, CreateAccountInput } from './schemas.js';

export interface AccountRow {
  id: string;
  name: string;
  kind: AccountKindValue;
  institution: string | null;
  closing_day: number | null;
  due_day: number | null;
  credit_limit_cents: number | null;
  color: string | null;
  sort_order: number;
  archived_at: Date | null;
}

/** Colunas devolvidas em toda leitura de conta. */
export const ACCOUNT_COLUMNS =
  'id, name, kind, institution, closing_day, due_day, credit_limit_cents, color, sort_order, archived_at';

/**
 * `GET {ws}/accounts` (BE-030): contas do workspace por `sort_order`, depois por nome sem
 * diferenciar maiúsculas e por `id` para desempate estável. `kinds` vazio ou ausente = todos os
 * tipos. O `bigint` de `credit_limit_cents` volta como `number` pelo parser de `int8` (BE-004).
 */
export async function listAccounts(
  tx: Tx,
  workspaceId: string,
  includeArchived: boolean,
  kinds: AccountKindValue[] | undefined,
): Promise<AccountRow[]> {
  const { rows } = await tx.query<AccountRow>(
    `SELECT ${ACCOUNT_COLUMNS}
       FROM accounts
      WHERE workspace_id = $1
        AND ($2::boolean OR archived_at IS NULL)
        AND ($3::account_kind[] IS NULL OR kind = ANY($3::account_kind[]))
      ORDER BY sort_order, lower(name), id`,
    [workspaceId, includeArchived, kinds?.length ? kinds : null],
  );
  return rows;
}

/**
 * `GET {ws}/accounts/{id}` (BE-032): uma conta do workspace pelo `id`, arquivada ou não (o detalhe
 * de uma conta arquivada ainda serve ao histórico). `undefined` se não existe ou é de outro
 * workspace.
 */
export async function findAccount(
  tx: Tx,
  workspaceId: string,
  accountId: string,
): Promise<AccountRow | undefined> {
  const { rows } = await tx.query<AccountRow>(
    `SELECT ${ACCOUNT_COLUMNS} FROM accounts WHERE workspace_id = $1 AND id = $2`,
    [workspaceId, accountId],
  );
  return rows[0];
}

/** Grava a conta (`id` do cliente ou gerado pelo banco) e devolve a linha criada. */
export async function insertAccount(
  tx: Tx,
  workspaceId: string,
  input: CreateAccountInput,
): Promise<AccountRow> {
  const { rows } = await tx.query<AccountRow>(
    `INSERT INTO accounts (id, workspace_id, name, kind, institution, closing_day, due_day,
                           credit_limit_cents, color, sort_order)
     VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, $3, $4, $5, $6, $7, $8, $9, $10)
     RETURNING ${ACCOUNT_COLUMNS}`,
    [
      input.id ?? null,
      workspaceId,
      input.name,
      input.kind,
      input.institution ?? null,
      input.closing_day ?? null,
      input.due_day ?? null,
      input.credit_limit_cents ?? null,
      input.color ?? null,
      input.sort_order ?? 0,
    ],
  );
  return rows[0]!;
}

/** Colunas que o `PATCH` (BE-033) pode mudar. `archived_at: null` desarquiva. */
export interface UpdateAccountFields {
  name?: string | undefined;
  kind?: AccountKindValue | undefined;
  institution?: string | null | undefined;
  closing_day?: number | null | undefined;
  due_day?: number | null | undefined;
  credit_limit_cents?: number | null | undefined;
  color?: string | null | undefined;
  sort_order?: number | undefined;
  archived_at?: null | undefined;
}

/**
 * `PATCH {ws}/accounts/{id}` (BE-033): atualiza só as colunas enviadas (`buildPatch`). Sem nenhum
 * campo, devolve a linha atual sem `UPDATE`. `undefined` se a conta não existe no workspace. Nome
 * repetido entre as ativas (ao renomear ou ao desarquivar) lança `23505 accounts_name_per_ws`
 * (`409 DUPLICATE_NAME`).
 */
export async function updateAccount(
  tx: Tx,
  workspaceId: string,
  accountId: string,
  fields: UpdateAccountFields,
): Promise<AccountRow | undefined> {
  const patch = buildPatch({ ...fields }, 3);
  if (!patch) return findAccount(tx, workspaceId, accountId);
  const { rows } = await tx.query<AccountRow>(
    `UPDATE accounts SET ${patch.set}
      WHERE workspace_id = $1 AND id = $2
  RETURNING ${ACCOUNT_COLUMNS}`,
    [workspaceId, accountId, ...patch.values],
  );
  return rows[0];
}

/**
 * A conta tem algum lançamento, contando os excluídos (o histórico existe)? Bloqueia a troca de
 * `kind` de/para `credit_card` (BE-033).
 */
export async function hasTransactions(
  tx: Tx,
  workspaceId: string,
  accountId: string,
): Promise<boolean> {
  const { rows } = await tx.query<{ exists: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM transactions WHERE workspace_id = $1 AND account_id = $2)`,
    [workspaceId, accountId],
  );
  return rows[0]!.exists;
}

/** Recorrentes de receita não arquivados da conta: ela não pode virar cartão (BE-159). */
export async function recurringIncomeTemplateIds(
  tx: Tx,
  workspaceId: string,
  accountId: string,
): Promise<string[]> {
  const { rows } = await tx.query<{ id: string }>(
    `SELECT id FROM recurring_templates
      WHERE workspace_id = $1 AND account_id = $2 AND type = 'income' AND archived_at IS NULL
      ORDER BY created_at, id`,
    [workspaceId, accountId],
  );
  return rows.map((r) => r.id);
}

/**
 * Parcelamentos **não cancelados** da conta com parcela no mês `month` ou depois (último mês =
 * `first_reference_month + installments_count - 1`). Bloqueiam o arquivamento (BE-034).
 */
export async function activeInstallmentPlanIds(
  tx: Tx,
  workspaceId: string,
  accountId: string,
  month: string,
): Promise<string[]> {
  const { rows } = await tx.query<{ id: string }>(
    `SELECT id FROM installment_plans
      WHERE workspace_id = $1 AND account_id = $2 AND ${activeInstallmentPlansWhere('$3')}
      ORDER BY first_reference_month, id`,
    [workspaceId, accountId, month],
  );
  return rows.map((r) => r.id);
}

/**
 * Recorrentes **ativos** da conta: não arquivados e sem fim, ou com fim no mês `month` ou depois.
 * Bloqueiam o arquivamento (BE-034).
 */
export async function activeRecurringTemplateIds(
  tx: Tx,
  workspaceId: string,
  accountId: string,
  month: string,
): Promise<string[]> {
  const { rows } = await tx.query<{ id: string }>(
    `SELECT id FROM recurring_templates
      WHERE workspace_id = $1 AND account_id = $2 AND ${activeRecurringWhere('$3')}
      ORDER BY starts_on_month, id`,
    [workspaceId, accountId, month],
  );
  return rows.map((r) => r.id);
}

/** Arquiva a conta. Idempotente: já arquivada, nada muda (mantém o `archived_at` original). */
export async function archiveAccount(tx: Tx, workspaceId: string, accountId: string) {
  await tx.query(
    `UPDATE accounts SET archived_at = now()
      WHERE workspace_id = $1 AND id = $2 AND archived_at IS NULL`,
    [workspaceId, accountId],
  );
}
