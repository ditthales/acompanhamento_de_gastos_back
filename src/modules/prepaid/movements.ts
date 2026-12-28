// Gastos, recargas e conferências do saldo de um cartão pré-pago (BE-204).
import type { Tx } from '../../db/tx.js';
import { decodeCursor, encodeCursor } from '../../lib/cursor.js';
import type { IsoDate } from '../../lib/dates.js';
import { businessRule, notFound } from '../../lib/errors.js';
import { todayForUser } from '../settlements/repository.js';
import {
  countMovements as countMovementRows,
  deleteMovement as deleteMovementRow,
  findCard,
  findCardForUpdate,
  findMovement,
  insertMovement,
  listMovements as listMovementRows,
  updateMovement as updateMovementRow,
  type CardRow,
  type MovementRow,
} from './repository.js';
import type {
  CardBody,
  CreateMovementInput,
  ListMovementsInput,
  MovementBody,
  MovementListBody,
  MovementResultBody,
  UpdateMovementInput,
} from './schemas.js';
import { getCard } from './service.js';

function toMovement(row: MovementRow): MovementBody {
  return {
    id: row.id,
    card_id: row.card_id,
    kind: row.kind,
    amount_cents: row.amount_cents,
    occurred_on: row.occurred_on,
    description: row.description,
    created_at: row.created_at.toISOString(),
  };
}

/** O valor chega sempre positivo; o sinal vem do tipo. */
const signed = (kind: MovementRow['kind'], cents: number) => (kind === 'spend' ? -cents : cents);

/** O saldo é o de hoje, então nada entra com data que ainda não chegou. */
function assertNotFuture(occurredOn: IsoDate, today: IsoDate): void {
  if (occurredOn > today) throw businessRule('future_date', { field: 'occurred_on' });
}

/**
 * Trava o cartão até o fim da transação, para um gasto e uma conferência ao mesmo tempo não errarem o
 * ajuste. Inexistente: `404`. Arquivado não recebe nem perde movimento: `422 archived_reference`.
 */
async function lockActiveCard(tx: Tx, workspaceId: string, cardId: string): Promise<CardRow> {
  const card = await findCardForUpdate(tx, workspaceId, cardId);
  if (!card) throw notFound();
  if (card.archived_at) throw businessRule('archived_reference');
  return card;
}

/** Trava o cartão do movimento e só então lê o movimento, que outra transação pode ter mudado. */
async function lockMovement(tx: Tx, workspaceId: string, id: string): Promise<MovementRow> {
  const found = await findMovement(tx, workspaceId, id);
  if (!found) throw notFound();
  await lockActiveCard(tx, workspaceId, found.card_id);
  const row = await findMovement(tx, workspaceId, id);
  if (!row) throw notFound();
  if (row.kind === 'opening') throw businessRule('opening_movement');
  return row;
}

/** `POST {ws}/prepaid-cards/{id}/movements`: gasto ou recarga. `today` só muda na demonstração. */
export async function createMovement(
  tx: Tx,
  workspaceId: string,
  cardId: string,
  input: CreateMovementInput,
  now?: IsoDate,
): Promise<MovementResultBody> {
  await lockActiveCard(tx, workspaceId, cardId);
  const today = now ?? (await todayForUser(tx));
  const occurredOn = input.occurred_on ?? today;
  assertNotFuture(occurredOn, today);
  const movement = await insertMovement(tx, workspaceId, {
    id: input.id,
    card_id: cardId,
    kind: input.kind,
    amount_cents: signed(input.kind, input.amount_cents),
    occurred_on: occurredOn,
    description: input.description,
  });
  return { movement: toMovement(movement), card: await getCard(tx, workspaceId, cardId, today) };
}

/**
 * `PUT {ws}/prepaid-cards/{id}/balance`: grava a diferença entre o saldo informado e o calculado. Sem
 * diferença, grava 0: a data da conferência também conta.
 */
export async function checkBalance(
  tx: Tx,
  workspaceId: string,
  cardId: string,
  balanceCents: number,
): Promise<MovementResultBody> {
  const card = await lockActiveCard(tx, workspaceId, cardId);
  const today = await todayForUser(tx);
  const movement = await insertMovement(tx, workspaceId, {
    card_id: cardId,
    kind: 'adjustment',
    amount_cents: balanceCents - card.balance_cents,
    occurred_on: today,
  });
  return { movement: toMovement(movement), card: await getCard(tx, workspaceId, cardId, today) };
}

/**
 * `PATCH {ws}/prepaid-movements/{id}`: valor, data e descrição de um gasto ou recarga. O saldo de
 * abertura (`422 opening_movement`) e o ajuste (`422 adjustment_movement`) se corrigem conferindo o
 * saldo.
 */
export async function updateMovement(
  tx: Tx,
  workspaceId: string,
  id: string,
  input: UpdateMovementInput,
): Promise<MovementResultBody> {
  const row = await lockMovement(tx, workspaceId, id);
  if (row.kind === 'adjustment') throw businessRule('adjustment_movement');
  const today = await todayForUser(tx);
  if (input.occurred_on !== undefined) assertNotFuture(input.occurred_on, today);
  await updateMovementRow(tx, workspaceId, id, {
    ...input,
    amount_cents:
      input.amount_cents === undefined ? undefined : signed(row.kind, input.amount_cents),
  });
  return {
    movement: toMovement((await findMovement(tx, workspaceId, id))!),
    card: await getCard(tx, workspaceId, row.card_id, today),
  };
}

/** `DELETE {ws}/prepaid-movements/{id}`: apaga de vez e devolve o cartão com o saldo novo. */
export async function deleteMovement(tx: Tx, workspaceId: string, id: string): Promise<CardBody> {
  const row = await lockMovement(tx, workspaceId, id);
  await deleteMovementRow(tx, workspaceId, id);
  return getCard(tx, workspaceId, row.card_id);
}

/** Uma página de linhas (`limit + 1` lidas) → itens e o cursor da próxima. */
export function toMovementPage(rows: MovementRow[], limit: number): MovementListBody {
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    items: page.map(toMovement),
    next_cursor:
      rows.length > limit && last
        ? encodeCursor({ o: last.occurred_on, c: last.created_at_text, i: last.id })
        : null,
  };
}

/** `GET {ws}/prepaid-cards/{id}/movements`: uma página, do mais recente para o mais antigo. */
export async function listMovements(
  tx: Tx,
  workspaceId: string,
  cardId: string,
  query: ListMovementsInput,
): Promise<MovementListBody> {
  const cursor = query.cursor === undefined ? undefined : decodeCursor(query.cursor);
  if (!(await findCard(tx, workspaceId, cardId))) throw notFound();
  return toMovementPage(
    await listMovementRows(tx, workspaceId, cardId, query.limit, cursor),
    query.limit,
  );
}

/** Quantos movimentos o cartão tem, em todas as páginas. */
export const countMovements = (tx: Tx, workspaceId: string, cardId: string): Promise<number> =>
  countMovementRows(tx, workspaceId, cardId);
