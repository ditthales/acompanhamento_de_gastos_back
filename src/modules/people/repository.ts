// Só SQL. Funções pequenas, nomeadas pelo que fazem.
import { buildPatch } from '../../db/patch.js';
import type { Tx } from '../../db/tx.js';

export interface PersonRow {
  id: string;
  name: string;
  is_self: boolean;
  notes: string | null;
  archived_at: Date | null;
}

export interface PersonWithBalanceRow extends PersonRow {
  balance_cents: number;
}

/**
 * `GET {ws}/people` (BE-023): pessoas do workspace com o saldo total de cada uma em todos os
 * ciclos (`person_cycle_balances`). "Eu" primeiro, depois por nome sem diferenciar maiúsculas e
 * por `id` para desempate estável. O `bigint` volta como `number` pelo parser de `int8` (BE-004).
 */
export async function listPeople(
  tx: Tx,
  workspaceId: string,
  includeArchived: boolean,
): Promise<PersonWithBalanceRow[]> {
  const { rows } = await tx.query<PersonWithBalanceRow>(
    `SELECT p.id, p.name, p.is_self, p.notes, p.archived_at,
            COALESCE((SELECT SUM(b.balance_cents) FROM person_cycle_balances b
                       WHERE b.person_id = p.id), 0)::bigint AS balance_cents
       FROM people p
      WHERE p.workspace_id = $1 AND ($2::boolean OR p.archived_at IS NULL)
      ORDER BY p.is_self DESC, lower(p.name), p.id`,
    [workspaceId, includeArchived],
  );
  return rows;
}

export interface InsertPersonInput {
  id?: string | undefined;
  name: string;
  notes?: string | null | undefined;
}

/**
 * `POST {ws}/people` (BE-024): cria uma pessoa (nunca "eu": `is_self` fica no padrão `false`).
 * Nome repetido entre as ativas, sem diferenciar maiúsculas, lança `23505 people_name_per_ws`
 * (`409 DUPLICATE_NAME`); `id` repetido lança `people_pkey` (`409 DUPLICATE_ID`).
 */
export async function insertPerson(
  tx: Tx,
  workspaceId: string,
  input: InsertPersonInput,
): Promise<PersonRow> {
  const { rows } = await tx.query<PersonRow>(
    `INSERT INTO people (id, workspace_id, name, notes)
     VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, $3, $4)
     RETURNING id, name, is_self, notes, archived_at`,
    [input.id ?? null, workspaceId, input.name, input.notes ?? null],
  );
  return rows[0]!;
}

/** Uma pessoa do workspace pelo `id` (arquivada ou não); `undefined` se não existe ou é de outro. */
export async function findPerson(
  tx: Tx,
  workspaceId: string,
  personId: string,
): Promise<PersonRow | undefined> {
  const { rows } = await tx.query<PersonRow>(
    `SELECT id, name, is_self, notes, archived_at
       FROM people WHERE workspace_id = $1 AND id = $2`,
    [workspaceId, personId],
  );
  return rows[0];
}

export interface UpdatePersonFields {
  name?: string | undefined;
  notes?: string | null | undefined;
  /** `null` desarquiva. */
  archived_at?: null | undefined;
}

/**
 * `PATCH {ws}/people/{id}` (BE-025): atualiza só as colunas enviadas (`buildPatch`). Sem nenhum
 * campo, devolve a linha atual sem `UPDATE`. `undefined` se a pessoa não existe no workspace.
 * Nome repetido entre as ativas (ao renomear ou ao desarquivar) lança `23505 people_name_per_ws`
 * (`409 DUPLICATE_NAME`).
 */
export async function updatePerson(
  tx: Tx,
  workspaceId: string,
  personId: string,
  fields: UpdatePersonFields,
): Promise<PersonRow | undefined> {
  const patch = buildPatch({ ...fields }, 3);
  if (!patch) return findPerson(tx, workspaceId, personId);
  const { rows } = await tx.query<PersonRow>(
    `UPDATE people SET ${patch.set}
      WHERE workspace_id = $1 AND id = $2
  RETURNING id, name, is_self, notes, archived_at`,
    [workspaceId, personId, ...patch.values],
  );
  return rows[0];
}

/**
 * `DELETE {ws}/people/{id}` (BE-026): ids das regras de divisão **ativas** (não arquivadas) em que
 * a pessoa participa, em ordem estável. Bloqueiam o arquivamento (`used_in_split_rule`).
 */
export async function activeRulesUsingPerson(
  tx: Tx,
  workspaceId: string,
  personId: string,
): Promise<string[]> {
  const { rows } = await tx.query<{ id: string }>(
    `SELECT r.id
       FROM split_rules r
       JOIN split_rule_participants sp ON sp.split_rule_id = r.id
      WHERE r.workspace_id = $1 AND sp.person_id = $2 AND r.archived_at IS NULL
      ORDER BY r.created_at, r.id`,
    [workspaceId, personId],
  );
  return rows.map((r) => r.id);
}

/**
 * Saldo em aberto da pessoa: a **soma** de `balance_cents` em todos os ciclos
 * (`person_cycle_balances`), o mesmo `total_balance_cents` de BE-103. +100 num ciclo e −100 em
 * outro dá 0.
 */
export async function openBalance(tx: Tx, workspaceId: string, personId: string): Promise<number> {
  const { rows } = await tx.query<{ open_balance_cents: number }>(
    `SELECT COALESCE(SUM(balance_cents), 0)::bigint AS open_balance_cents
       FROM person_cycle_balances WHERE workspace_id = $1 AND person_id = $2`,
    [workspaceId, personId],
  );
  return rows[0]!.open_balance_cents;
}

/** Arquiva a pessoa. Idempotente: já arquivada, nada muda (mantém o `archived_at` original). */
export async function archivePerson(tx: Tx, workspaceId: string, personId: string): Promise<void> {
  await tx.query(
    `UPDATE people SET archived_at = now()
      WHERE workspace_id = $1 AND id = $2 AND archived_at IS NULL`,
    [workspaceId, personId],
  );
}
