// Só SQL. Funções pequenas, nomeadas pelo que fazem.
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
