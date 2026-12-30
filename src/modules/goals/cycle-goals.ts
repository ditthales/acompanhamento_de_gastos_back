// As reservas vistas por um ciclo (BE-216).
import type { Tx } from '../../db/tx.js';
import { notFound } from '../../lib/errors.js';
import { findCycleWithNeighbors } from '../cycles/repository.js';
import { toMovement } from './movements.js';
import { listCycleGoals, listCycleMovements } from './repository.js';
import type { CycleGoalsBody, MovementBody } from './schemas.js';

/**
 * `GET {ws}/cycles/{id}/goals`: como cada reserva começou o ciclo, o que mudou nele e como terminou. O
 * saldo de `GET {ws}/goals` é o de hoje, e não serve para um ciclo que já passou.
 */
export async function getCycleGoals(
  tx: Tx,
  workspaceId: string,
  cycleId: string,
): Promise<CycleGoalsBody> {
  const cycle = await findCycleWithNeighbors(tx, workspaceId, cycleId);
  if (!cycle) throw notFound();
  const rows = await listCycleGoals(tx, workspaceId, cycleId);
  const movements = new Map<string, MovementBody[]>();
  for (const row of await listCycleMovements(tx, workspaceId, cycle)) {
    const list = movements.get(row.goal_id) ?? [];
    list.push(toMovement(row));
    movements.set(row.goal_id, list);
  }

  return {
    items: rows.map(({ missing_cents, archived_at, ...row }) => {
      const closing =
        row.opening_cents + row.deposited_cents - row.withdrawn_cents + row.adjusted_cents;
      return {
        ...row,
        archived_at: archived_at ? archived_at.toISOString() : null,
        pending_cents:
          cycle.status === 'closed' ? 0 : Math.max(row.planned_cents - row.deposited_cents, 0),
        closing_cents: closing,
        expected_closing_cents: closing + missing_cents,
        movements: movements.get(row.goal_id) ?? [],
      };
    }),
  };
}
