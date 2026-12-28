// Regras de negócio dos cartões (BE-204). Recebe o `tx` da transação e chama o repositório.
import type { Tx } from '../../db/tx.js';
import type { IsoDate } from '../../lib/dates.js';
import { businessRule, notFound } from '../../lib/errors.js';
import { todayForUser } from '../settlements/repository.js';
import {
  archiveCard as archiveCardRow,
  findCard,
  findCardForUpdate,
  insertCard,
  insertMovement,
  listCards as listCardRows,
  updateCard as updateCardRow,
  type CardRow,
} from './repository.js';
import type {
  CardBody,
  CardListBody,
  CreateCardInput,
  ListCardsInput,
  UpdateCardInput,
} from './schemas.js';
import { topupForecast } from './topup.js';

const NO_FORECAST = { next_topup_on: null, overdue_topup_on: null, per_day_cents: null };

/** Linha do banco → `PrepaidCard` da API. Arquivado não tem previsão. */
export function toCard({ last_topup_on, ...row }: CardRow, today: IsoDate): CardBody {
  return {
    ...row,
    ...(row.archived_at ? NO_FORECAST : topupForecast({ ...row, last_topup_on, today })),
    archived_at: row.archived_at ? row.archived_at.toISOString() : null,
  };
}

/** `GET {ws}/prepaid-cards`. */
export async function listCards(
  tx: Tx,
  workspaceId: string,
  query: ListCardsInput,
): Promise<CardListBody> {
  const today = await todayForUser(tx);
  const rows = await listCardRows(tx, workspaceId, query.include_archived);
  return { items: rows.map((r) => toCard(r, today)) };
}

/** `GET {ws}/prepaid-cards/{id}`: o cartão, arquivado ou não. Inexistente: `404`. */
export async function getCard(
  tx: Tx,
  workspaceId: string,
  cardId: string,
  today?: IsoDate,
): Promise<CardBody> {
  const row = await findCard(tx, workspaceId, cardId);
  if (!row) throw notFound();
  return toCard(row, today ?? (await todayForUser(tx)));
}

/**
 * `POST {ws}/prepaid-cards`: cria o cartão e grava o saldo informado como movimento de abertura. Nome
 * repetido entre os ativos: `409 DUPLICATE_NAME`. `today` só muda na demonstração.
 */
export async function createCard(
  tx: Tx,
  workspaceId: string,
  input: CreateCardInput,
  today?: IsoDate,
): Promise<CardBody> {
  const openedOn = today ?? (await todayForUser(tx));
  const id = await insertCard(tx, workspaceId, {
    id: input.id,
    name: input.name,
    color: input.color ?? null,
    topup_cents: input.topup_cents ?? null,
    topup_day: input.topup_day ?? null,
  });
  await insertMovement(tx, workspaceId, {
    card_id: id,
    kind: 'opening',
    amount_cents: input.balance_cents,
    occurred_on: openedOn,
  });
  return getCard(tx, workspaceId, id, openedOn);
}

/**
 * `PATCH {ws}/prepaid-cards/{id}`: edita ou restaura (`archived: false`). O valor e o dia da recarga
 * precisam terminar os dois preenchidos ou os dois vazios: senão, `422 incomplete_topup`.
 */
export async function updateCard(
  tx: Tx,
  workspaceId: string,
  cardId: string,
  input: UpdateCardInput,
): Promise<CardBody> {
  const { archived, ...fields } = input;
  const cur = await findCardForUpdate(tx, workspaceId, cardId);
  if (!cur) throw notFound();
  const { topup_cents: topupCents, topup_day: topupDay } = {
    topup_cents: fields.topup_cents === undefined ? cur.topup_cents : fields.topup_cents,
    topup_day: fields.topup_day === undefined ? cur.topup_day : fields.topup_day,
  };
  if ((topupCents === null) !== (topupDay === null)) {
    throw businessRule('incomplete_topup', {
      field: topupCents === null ? 'topup_cents' : 'topup_day',
    });
  }
  await updateCardRow(tx, workspaceId, cardId, {
    ...fields,
    archived_at: archived === false ? null : undefined,
  });
  return getCard(tx, workspaceId, cardId);
}

/** `DELETE {ws}/prepaid-cards/{id}`: arquiva. Os movimentos ficam. Já arquivado: nada muda. */
export async function archiveCard(tx: Tx, workspaceId: string, cardId: string): Promise<void> {
  if (!(await findCardForUpdate(tx, workspaceId, cardId))) throw notFound();
  await archiveCardRow(tx, workspaceId, cardId);
}
