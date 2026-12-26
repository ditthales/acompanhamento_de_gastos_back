// Regras de negócio. Recebe o `tx` da transação e chama o repositório.
import type { Tx } from '../../db/tx.js';
import { decodeCursor, encodeCursor } from '../../lib/cursor.js';
import { ApiError, businessRule, notFound } from '../../lib/errors.js';
import { assertCycleWritable } from '../cycles/guard.js';
import {
  deleteSettlement as deleteSettlementRow,
  findAccountForSettlement,
  findPersonForSettlement,
  findSettlement,
  insertSettlement,
  countSettlementRows,
  listSettlementRows,
  personCycleBalance,
  todayForUser,
  type SettlementRow,
} from './repository.js';
import type {
  CreateSettlementInput,
  CreateSettlementResultBody,
  ListSettlementsInput,
  SettlementListBody,
  SettlementBody,
} from './schemas.js';

const invalidReference = (field: string) =>
  new ApiError(422, 'INVALID_REFERENCE', undefined, [{ field, issue: 'not_found' }]);

/** Linha do banco → objeto Acerto. */
export function toSettlementBody(row: SettlementRow): SettlementBody {
  return {
    id: row.id,
    person_id: row.person_id,
    person_name: row.person_name,
    cycle_id: row.cycle_id,
    account_id: row.account_id,
    amount_cents: row.amount_cents,
    settled_on: row.settled_on,
    notes: row.notes,
    created_at: row.created_at.toISOString(),
  };
}

/**
 * Registra um acerto (BE-101). Pessoa: existe (`422 INVALID_REFERENCE`), não é "eu"
 * (`self_person`) e está ativa (`person_archived`). Ciclo: existe e não está fechado
 * (`409 CYCLE_CLOSED`). Conta, se veio: existe e está ativa (`archived_reference`). Com
 * `settle_balance`, o valor é o saldo atual da pessoa no ciclo (0 dá `nothing_to_settle`).
 * Acerto maior que o saldo é permitido: `balance_after_cents` fica negativo.
 */
export async function createSettlement(
  tx: Tx,
  workspaceId: string,
  input: CreateSettlementInput,
): Promise<CreateSettlementResultBody> {
  const person = await findPersonForSettlement(tx, workspaceId, input.person_id);
  if (!person) throw invalidReference('person_id');
  if (person.is_self) throw businessRule('self_person', { field: 'person_id' });
  if (person.archived) throw businessRule('person_archived', { field: 'person_id' });

  await assertCycleWritable(tx, workspaceId, input.cycle_id);

  const accountId = input.account_id ?? null;
  if (accountId) {
    const account = await findAccountForSettlement(tx, workspaceId, accountId);
    if (!account) throw invalidReference('account_id');
    if (account.archived) throw businessRule('archived_reference', { field: 'account_id' });
  }

  const balanceBefore = await personCycleBalance(tx, workspaceId, input.person_id, input.cycle_id);
  const amount = input.amount_cents ?? balanceBefore;
  if (amount === 0) throw businessRule('nothing_to_settle', { field: 'settle_balance' });

  const id = await insertSettlement(tx, workspaceId, {
    id: input.id,
    person_id: input.person_id,
    cycle_id: input.cycle_id,
    account_id: accountId,
    amount_cents: amount,
    settled_on: input.settled_on ?? (await todayForUser(tx)),
    notes: input.notes ?? null,
  });

  const row = (await findSettlement(tx, workspaceId, id))!;
  return { settlement: toSettlementBody(row), balance_after_cents: balanceBefore - amount };
}

/**
 * `GET {ws}/settlements` (BE-100): uma página de acertos em `(settled_on, created_at, id) DESC`,
 * filtrada por pessoa e por ciclo. O `id` desempata linhas com a mesma data e o mesmo instante.
 */
export async function listSettlements(
  tx: Tx,
  workspaceId: string,
  query: ListSettlementsInput,
): Promise<SettlementListBody> {
  const cursor = query.cursor === undefined ? undefined : decodeCursor(query.cursor);
  const rows = await listSettlementRows(
    tx,
    workspaceId,
    { personId: query.person_id, cycleId: query.cycle_id },
    query.limit,
    cursor,
  );
  const page = rows.slice(0, query.limit);
  const last = page[page.length - 1];
  return {
    items: page.map(toSettlementBody),
    next_cursor:
      rows.length > query.limit && last
        ? encodeCursor({ o: last.settled_on, c: last.created_at_text, i: last.id })
        : null,
  };
}

/** Quantos acertos há com estes filtros, em todas as páginas. */
export const countSettlements = (
  tx: Tx,
  workspaceId: string,
  filters: Pick<ListSettlementsInput, 'person_id' | 'cycle_id'>,
): Promise<number> =>
  countSettlementRows(tx, workspaceId, { personId: filters.person_id, cycleId: filters.cycle_id });

/**
 * `DELETE {ws}/settlements/{id}` (BE-102): apaga de vez um acerto lançado errado; o saldo da
 * pessoa no ciclo volta ao que era. Acerto que não existe: `404`. Ciclo fechado: `409`.
 */
export async function deleteSettlement(tx: Tx, workspaceId: string, id: string): Promise<void> {
  const row = await findSettlement(tx, workspaceId, id);
  if (!row) throw notFound();
  await assertCycleWritable(tx, workspaceId, row.cycle_id);
  await deleteSettlementRow(tx, workspaceId, id);
}
