// Valor combinado com a pessoa no ciclo (BE-114): quanto ela disse que vai pagar. Só muda o que se
// espera receber (`person_cycle_expected`); o saldo real e a passagem no fechamento (carryover.ts)
// não leem daqui.
import type { Tx } from '../../db/tx.js';
import { businessRule, notFound } from '../../lib/errors.js';
import { findPerson } from '../people/repository.js';
import { assertCycleWritable } from './guard.js';
import { findCycleWithNeighbors } from './repository.js';
import type { AgreementBody, PutAgreementInput } from './schemas.js';

/** Ciclo da URL: não existe → `404`; fechado → `409 CYCLE_CLOSED`. Fica travado (`FOR SHARE`). */
export async function writableCycle(tx: Tx, workspaceId: string, cycleId: string): Promise<void> {
  if (!(await findCycleWithNeighbors(tx, workspaceId, cycleId))) throw notFound();
  await assertCycleWritable(tx, workspaceId, cycleId);
}

/**
 * `PUT {ws}/cycles/{id}/people/{personId}/agreement`: cria ou troca o combinado e devolve como
 * fica o ciclo. "Eu": `422 self_person`. Arquivada: `422 person_archived`. A pessoa pode ainda não
 * ter saldo no ciclo: o combinado fica guardado.
 */
export async function putAgreement(
  tx: Tx,
  workspaceId: string,
  cycleId: string,
  personId: string,
  input: PutAgreementInput,
): Promise<AgreementBody> {
  await writableCycle(tx, workspaceId, cycleId);
  const person = await findPerson(tx, workspaceId, personId);
  if (!person) throw notFound();
  if (person.is_self) throw businessRule('self_person');
  if (person.archived_at) throw businessRule('person_archived');

  await tx.query(
    `INSERT INTO person_cycle_agreements (workspace_id, person_id, cycle_id, amount_cents)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (person_id, cycle_id) DO UPDATE SET amount_cents = EXCLUDED.amount_cents`,
    [workspaceId, personId, cycleId, input.amount_cents],
  );

  const { rows } = await tx.query<Omit<AgreementBody, 'person_id' | 'cycle_id' | 'agreed_cents'>>(
    `SELECT balance_cents::int8 AS balance_cents, forecast_in_cents::int8 AS forecast_in_cents,
            pending_cents::int8 AS pending_cents, deferred_cents::int8 AS deferred_cents
       FROM person_cycle_expected
      WHERE workspace_id = $1 AND cycle_id = $2 AND person_id = $3`,
    [workspaceId, cycleId, personId],
  );
  return {
    person_id: personId,
    cycle_id: cycleId,
    agreed_cents: input.amount_cents,
    ...(rows[0] ?? { balance_cents: 0, forecast_in_cents: 0, pending_cents: 0, deferred_cents: 0 }),
  };
}

/**
 * `DELETE {ws}/cycles/{id}/people/{personId}/agreement`: volta a contar o saldo inteiro. Sem
 * combinado, não faz nada. Vale também para pessoa arquivada depois de combinar.
 */
export async function deleteAgreement(
  tx: Tx,
  workspaceId: string,
  cycleId: string,
  personId: string,
): Promise<void> {
  await writableCycle(tx, workspaceId, cycleId);
  if (!(await findPerson(tx, workspaceId, personId))) throw notFound();
  await tx.query(
    `DELETE FROM person_cycle_agreements
      WHERE workspace_id = $1 AND cycle_id = $2 AND person_id = $3`,
    [workspaceId, cycleId, personId],
  );
}
