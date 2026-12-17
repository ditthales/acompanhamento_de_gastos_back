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
