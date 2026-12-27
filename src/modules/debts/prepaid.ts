// Os cartões pré-pagos que o dono do espaço compartilhou comigo (BE-205, D-049).
import type { Tx } from '../../db/tx.js';
import { decodeCursor, encodeCursor } from '../../lib/cursor.js';
import { notFound } from '../../lib/errors.js';
import type { ListMovementsInput } from '../prepaid/schemas.js';
import { topupForecast } from '../prepaid/topup.js';
import { todayForUser } from '../settlements/repository.js';
import { listMyDebts, listMyPrepaidCards, listMyPrepaidMovements } from './repository.js';
import type { SharedCardListBody, SharedMovementListBody } from './schemas.js';

/** `GET /v1/debts/{personId}/prepaid-cards`. Cadastro que não é meu: `404`. */
export async function getSharedCards(tx: Tx, personId: string): Promise<SharedCardListBody> {
  if (!(await listMyDebts(tx)).some((d) => d.person_id === personId)) throw notFound();
  const today = await todayForUser(tx);
  const rows = await listMyPrepaidCards(tx, personId);
  return {
    items: rows.map((row) => ({
      id: row.id,
      name: row.name,
      color: row.color,
      balance_cents: row.balance_cents,
      ...topupForecast({ ...row, today }),
      show_movements: row.show_movements,
    })),
  };
}

/**
 * `GET /v1/debts/{personId}/prepaid-cards/{cardId}/movements`: do mais recente para o mais antigo. Sem
 * ligação, sem compartilhamento ou sem `show_movements`: `404`, sem dizer qual foi.
 */
export async function getSharedMovements(
  tx: Tx,
  personId: string,
  cardId: string,
  query: ListMovementsInput,
): Promise<SharedMovementListBody> {
  const cursor = query.cursor === undefined ? undefined : decodeCursor(query.cursor);
  const card = (await listMyPrepaidCards(tx, personId)).find((c) => c.id === cardId);
  if (!card?.show_movements) throw notFound();
  const rows = await listMyPrepaidMovements(tx, personId, cardId, query.limit + 1, cursor);
  const page = rows.slice(0, query.limit);
  const last = page[page.length - 1];
  return {
    items: page.map((m) => ({
      id: m.id,
      kind: m.kind,
      amount_cents: m.amount_cents,
      occurred_on: m.occurred_on,
      description: m.description,
    })),
    next_cursor:
      rows.length > query.limit && last
        ? encodeCursor({ o: last.occurred_on, c: last.created_at_text, i: last.id })
        : null,
  };
}
