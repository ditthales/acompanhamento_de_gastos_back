// Só SQL. Funções pequenas, nomeadas pelo que fazem.
import type { Tx } from '../../db/tx.js';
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
