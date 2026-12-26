// Só SQL. Funções pequenas, nomeadas pelo que fazem.
import type { Tx } from '../../db/tx.js';
import type { PageCursor } from '../../lib/cursor.js';
import type { IsoDate } from '../../lib/dates.js';

/** Linha de `settlements` com o nome da pessoa (objeto Acerto). */
export interface SettlementRow {
  id: string;
  person_id: string;
  person_name: string;
  cycle_id: string;
  account_id: string | null;
  amount_cents: number;
  settled_on: IsoDate;
  notes: string | null;
  created_at: Date;
  /** `created_at` com microssegundos, para o cursor (BE-100). */
  created_at_text: string;
}

/** Colunas do objeto Acerto (`s` = `settlements`, `p` = `people`). */
export const SETTLEMENT_COLUMNS = `
  s.id, s.person_id, p.name AS person_name, s.cycle_id, s.account_id,
  s.amount_cents::int8 AS amount_cents, s.settled_on, s.notes, s.created_at,
  to_char(s.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at_text`;

/** Um acerto do workspace, ou `undefined`. */
export async function findSettlement(
  tx: Tx,
  workspaceId: string,
  id: string,
): Promise<SettlementRow | undefined> {
  const { rows } = await tx.query<SettlementRow>(
    `SELECT ${SETTLEMENT_COLUMNS}
       FROM settlements s JOIN people p ON p.id = s.person_id
      WHERE s.workspace_id = $1 AND s.id = $2`,
    [workspaceId, id],
  );
  return rows[0];
}

/** Pessoa citada num acerto, travada com `FOR SHARE` (ninguém a arquiva no meio da gravação). */
export interface SettlementPersonRow {
  id: string;
  is_self: boolean;
  archived: boolean;
}

export async function findPersonForSettlement(
  tx: Tx,
  workspaceId: string,
  personId: string,
): Promise<SettlementPersonRow | undefined> {
  const { rows } = await tx.query<SettlementPersonRow>(
    `SELECT id, is_self, archived_at IS NOT NULL AS archived
       FROM people WHERE workspace_id = $1 AND id = $2 FOR SHARE`,
    [workspaceId, personId],
  );
  return rows[0];
}

/** Conta citada num acerto (`archived`), travada com `FOR SHARE`. */
export async function findAccountForSettlement(
  tx: Tx,
  workspaceId: string,
  accountId: string,
): Promise<{ archived: boolean } | undefined> {
  const { rows } = await tx.query<{ archived: boolean }>(
    `SELECT archived_at IS NOT NULL AS archived
       FROM accounts WHERE workspace_id = $1 AND id = $2 FOR SHARE`,
    [workspaceId, accountId],
  );
  return rows[0];
}

/**
 * Saldo da pessoa no ciclo (`person_cycle_balances`: devido − acertado); `0` sem partes nem
 * acertos. Positivo: ela me deve.
 */
export async function personCycleBalance(
  tx: Tx,
  workspaceId: string,
  personId: string,
  cycleId: string,
): Promise<number> {
  const { rows } = await tx.query<{ balance_cents: number }>(
    `SELECT COALESCE(
              (SELECT balance_cents FROM person_cycle_balances
                WHERE workspace_id = $1 AND person_id = $2 AND cycle_id = $3), 0
            )::int8 AS balance_cents`,
    [workspaceId, personId, cycleId],
  );
  return rows[0]!.balance_cents;
}

/** Hoje no fuso do usuário da requisição (`users.timezone`, padrão `America/Sao_Paulo`). */
export async function todayForUser(tx: Tx): Promise<IsoDate> {
  const { rows } = await tx.query<{ today: IsoDate }>(
    `SELECT (now() AT TIME ZONE COALESCE(
               (SELECT timezone FROM users WHERE id = current_app_user()),
               'America/Sao_Paulo'))::date AS today`,
  );
  return rows[0]!.today;
}

/** Campos de um acerto novo. */
export interface SettlementToSave {
  id: string | undefined;
  person_id: string;
  cycle_id: string;
  account_id: string | null;
  amount_cents: number;
  settled_on: IsoDate;
  notes: string | null;
}

/**
 * `POST {ws}/settlements` (BE-101): grava o acerto (`id` do cliente ou gerado) e devolve o `id`.
 * `id` repetido lança `23505 settlements_pkey` (`409 DUPLICATE_ID`).
 */
export async function insertSettlement(
  tx: Tx,
  workspaceId: string,
  s: SettlementToSave,
): Promise<string> {
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO settlements (id, workspace_id, person_id, cycle_id, account_id, amount_cents,
                              settled_on, notes)
     VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, $3, $4, $5, $6, $7, $8)
     RETURNING id`,
    [
      s.id ?? null,
      workspaceId,
      s.person_id,
      s.cycle_id,
      s.account_id,
      s.amount_cents,
      s.settled_on,
      s.notes,
    ],
  );
  return rows[0]!.id;
}

/**
 * Uma página de acertos em `(settled_on, created_at, id) DESC`, depois do `cursor`, com os
 * filtros. Busca `limit + 1` linhas: a sobra diz se há próxima página.
 */
export async function listSettlementRows(
  tx: Tx,
  workspaceId: string,
  filters: { personId: string | undefined; cycleId: string | undefined },
  limit: number,
  cursor?: PageCursor,
): Promise<SettlementRow[]> {
  const { rows } = await tx.query<SettlementRow>(
    `SELECT ${SETTLEMENT_COLUMNS}
       FROM settlements s JOIN people p ON p.id = s.person_id
      WHERE s.workspace_id = $1
        AND ($2::uuid IS NULL OR s.person_id = $2::uuid)
        AND ($3::uuid IS NULL OR s.cycle_id = $3::uuid)
        AND ($4::date IS NULL
             OR (s.settled_on, s.created_at, s.id) < ($4::date, $5::timestamptz, $6::uuid))
      ORDER BY s.settled_on DESC, s.created_at DESC, s.id DESC
      LIMIT $7`,
    [
      workspaceId,
      filters.personId ?? null,
      filters.cycleId ?? null,
      cursor?.o ?? null,
      cursor?.c ?? null,
      cursor?.i ?? null,
      limit + 1,
    ],
  );
  return rows;
}

/** Quantos acertos os mesmos filtros trazem ao todo. */
export async function countSettlementRows(
  tx: Tx,
  workspaceId: string,
  filters: { personId: string | undefined; cycleId: string | undefined },
): Promise<number> {
  const { rows } = await tx.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM settlements
      WHERE workspace_id = $1
        AND ($2::uuid IS NULL OR person_id = $2::uuid)
        AND ($3::uuid IS NULL OR cycle_id = $3::uuid)`,
    [workspaceId, filters.personId ?? null, filters.cycleId ?? null],
  );
  return rows[0]!.n;
}

/** `DELETE {ws}/settlements/{id}` (BE-102): exclusão definitiva (a tabela não tem `deleted_at`). */
export async function deleteSettlement(tx: Tx, workspaceId: string, id: string): Promise<void> {
  await tx.query(`DELETE FROM settlements WHERE workspace_id = $1 AND id = $2`, [workspaceId, id]);
}

/** Todos os acertos da pessoa no ciclo, na ordem de BE-100 (detalhe do extrato, BE-103). */
export async function listPersonCycleSettlements(
  tx: Tx,
  workspaceId: string,
  personId: string,
  cycleId: string,
): Promise<SettlementRow[]> {
  const { rows } = await tx.query<SettlementRow>(
    `SELECT ${SETTLEMENT_COLUMNS}
       FROM settlements s JOIN people p ON p.id = s.person_id
      WHERE s.workspace_id = $1 AND s.person_id = $2 AND s.cycle_id = $3
      ORDER BY s.settled_on DESC, s.created_at DESC, s.id DESC`,
    [workspaceId, personId, cycleId],
  );
  return rows;
}
