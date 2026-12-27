// Só SQL. Funções pequenas, nomeadas pelo que fazem.
import { buildPatch } from '../../db/patch.js';
import type { Tx } from '../../db/tx.js';
import type { PageCursor } from '../../lib/cursor.js';
import type { IsoDate } from '../../lib/dates.js';

/** Cartão com o saldo calculado (view `prepaid_card_status`). */
export interface CardRow {
  id: string;
  name: string;
  color: string | null;
  topup_cents: number | null;
  topup_day: number | null;
  balance_cents: number;
  last_topup_on: IsoDate | null;
  last_checked_on: IsoDate | null;
  archived_at: Date | null;
}

const CARD_COLUMNS = `id, name, color, topup_cents, topup_day, balance_cents, last_topup_on,
       last_checked_on, archived_at`;

/** Cartões do workspace, por nome. */
export async function listCards(
  tx: Tx,
  workspaceId: string,
  includeArchived: boolean,
): Promise<CardRow[]> {
  const { rows } = await tx.query<CardRow>(
    `SELECT ${CARD_COLUMNS} FROM prepaid_card_status
      WHERE workspace_id = $1 AND ($2::boolean OR archived_at IS NULL)
      ORDER BY lower(name), id`,
    [workspaceId, includeArchived],
  );
  return rows;
}

/** Um cartão do workspace, arquivado ou não. */
export async function findCard(
  tx: Tx,
  workspaceId: string,
  cardId: string,
): Promise<CardRow | undefined> {
  const { rows } = await tx.query<CardRow>(
    `SELECT ${CARD_COLUMNS} FROM prepaid_card_status WHERE workspace_id = $1 AND id = $2`,
    [workspaceId, cardId],
  );
  return rows[0];
}

/**
 * Trava o cartão até o fim da transação e só então o lê: o saldo lido já conta o que outra transação
 * gravou enquanto esta esperava. `undefined` se não existe no workspace.
 */
export async function findCardForUpdate(
  tx: Tx,
  workspaceId: string,
  cardId: string,
): Promise<CardRow | undefined> {
  await tx.query('SELECT 1 FROM prepaid_cards WHERE workspace_id = $1 AND id = $2 FOR UPDATE', [
    workspaceId,
    cardId,
  ]);
  return findCard(tx, workspaceId, cardId);
}

export interface CardFields {
  name: string;
  color: string | null;
  topup_cents: number | null;
  topup_day: number | null;
}

/** Grava o cartão e devolve o `id`. Nome repetido entre os ativos lança `prepaid_cards_name_per_ws`. */
export async function insertCard(
  tx: Tx,
  workspaceId: string,
  c: CardFields & { id: string | undefined },
): Promise<string> {
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO prepaid_cards (id, workspace_id, name, color, topup_cents, topup_day)
     VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, $3, $4, $5, $6)
     RETURNING id`,
    [c.id ?? null, workspaceId, c.name, c.color, c.topup_cents, c.topup_day],
  );
  return rows[0]!.id;
}

/** Colunas que o `PATCH` pode mudar. `archived_at: null` restaura. */
export type UpdateCardFields = {
  [K in keyof CardFields]?: CardFields[K] | undefined;
} & { archived_at?: null | undefined };

/** Atualiza só as colunas enviadas. */
export async function updateCard(
  tx: Tx,
  workspaceId: string,
  cardId: string,
  fields: UpdateCardFields,
): Promise<void> {
  const patch = buildPatch({ ...fields }, 3);
  if (!patch) return;
  await tx.query(`UPDATE prepaid_cards SET ${patch.set} WHERE workspace_id = $1 AND id = $2`, [
    workspaceId,
    cardId,
    ...patch.values,
  ]);
}

/** Arquiva o cartão; já arquivado, mantém a data original. */
export async function archiveCard(tx: Tx, workspaceId: string, cardId: string): Promise<void> {
  await tx.query(
    `UPDATE prepaid_cards SET archived_at = now()
      WHERE workspace_id = $1 AND id = $2 AND archived_at IS NULL`,
    [workspaceId, cardId],
  );
}

export type MovementKind = 'opening' | 'topup' | 'spend' | 'adjustment';

export interface MovementRow {
  id: string;
  card_id: string;
  kind: MovementKind;
  /** Com sinal: o que entra é positivo, o que sai é negativo. */
  amount_cents: number;
  occurred_on: IsoDate;
  description: string | null;
  created_at: Date;
  /** `created_at` com microssegundos, para o cursor. */
  created_at_text: string;
}

const MOVEMENT_COLUMNS = `id, card_id, kind, amount_cents, occurred_on, description, created_at,
       to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at_text`;

/** Um movimento do workspace, ou `undefined`. */
export async function findMovement(
  tx: Tx,
  workspaceId: string,
  id: string,
): Promise<MovementRow | undefined> {
  const { rows } = await tx.query<MovementRow>(
    `SELECT ${MOVEMENT_COLUMNS} FROM prepaid_movements WHERE workspace_id = $1 AND id = $2`,
    [workspaceId, id],
  );
  return rows[0];
}

export interface InsertMovementFields {
  id?: string | undefined;
  card_id: string;
  kind: MovementKind;
  amount_cents: number;
  occurred_on: IsoDate;
  description?: string | null | undefined;
}

/** Grava o movimento e o devolve. `id` repetido lança `prepaid_movements_pkey`. */
export async function insertMovement(
  tx: Tx,
  workspaceId: string,
  m: InsertMovementFields,
): Promise<MovementRow> {
  const { rows } = await tx.query<MovementRow>(
    `INSERT INTO prepaid_movements (id, workspace_id, card_id, kind, amount_cents, occurred_on,
                                    description)
     VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, $3, $4, $5, $6, $7)
     RETURNING ${MOVEMENT_COLUMNS}`,
    [
      m.id ?? null,
      workspaceId,
      m.card_id,
      m.kind,
      m.amount_cents,
      m.occurred_on,
      m.description ?? null,
    ],
  );
  return rows[0]!;
}

/** Atualiza só as colunas enviadas. */
export async function updateMovement(
  tx: Tx,
  workspaceId: string,
  id: string,
  fields: {
    amount_cents?: number | undefined;
    occurred_on?: IsoDate | undefined;
    description?: string | null | undefined;
  },
): Promise<void> {
  const patch = buildPatch(fields, 3);
  if (!patch) return;
  await tx.query(`UPDATE prepaid_movements SET ${patch.set} WHERE workspace_id = $1 AND id = $2`, [
    workspaceId,
    id,
    ...patch.values,
  ]);
}

/** Exclusão definitiva do movimento. */
export async function deleteMovement(tx: Tx, workspaceId: string, id: string): Promise<void> {
  await tx.query('DELETE FROM prepaid_movements WHERE workspace_id = $1 AND id = $2', [
    workspaceId,
    id,
  ]);
}

/**
 * Uma página de movimentos do cartão em `(occurred_on, created_at, id) DESC`, depois do `cursor`.
 * Busca `limit + 1` linhas: a sobra diz se há próxima página.
 */
export async function listMovements(
  tx: Tx,
  workspaceId: string,
  cardId: string,
  limit: number,
  cursor?: PageCursor,
): Promise<MovementRow[]> {
  const { rows } = await tx.query<MovementRow>(
    `SELECT ${MOVEMENT_COLUMNS}
       FROM prepaid_movements
      WHERE workspace_id = $1 AND card_id = $2
        AND ($3::date IS NULL
             OR (occurred_on, created_at, id) < ($3::date, $4::timestamptz, $5::uuid))
      ORDER BY occurred_on DESC, created_at DESC, id DESC
      LIMIT $6`,
    [workspaceId, cardId, cursor?.o ?? null, cursor?.c ?? null, cursor?.i ?? null, limit + 1],
  );
  return rows;
}

export interface CardShareRow {
  person_id: string;
  name: string;
  shared: boolean;
  show_movements: boolean;
}

/** As pessoas do espaço ligadas a um usuário, e se veem o cartão. */
export async function listCardShares(
  tx: Tx,
  workspaceId: string,
  cardId: string,
): Promise<CardShareRow[]> {
  const { rows } = await tx.query<CardShareRow>(
    `SELECT p.id AS person_id, p.name, s.person_id IS NOT NULL AS shared,
            COALESCE(s.show_movements, false) AS show_movements
       FROM people p
       LEFT JOIN prepaid_card_shares s
              ON s.workspace_id = p.workspace_id AND s.person_id = p.id AND s.card_id = $2
      WHERE p.workspace_id = $1 AND p.linked_user_id IS NOT NULL AND NOT p.is_self
      ORDER BY lower(p.name), p.id`,
    [workspaceId, cardId],
  );
  return rows;
}

/**
 * Se a pessoa está ligada a um usuário; `undefined` se não existe no workspace. Trava o cadastro até o
 * fim da transação, para ela não ser desligada antes de o compartilhamento ser gravado.
 */
export async function isLinkedPerson(
  tx: Tx,
  workspaceId: string,
  personId: string,
): Promise<boolean | undefined> {
  const { rows } = await tx.query<{ linked: boolean }>(
    `SELECT linked_user_id IS NOT NULL AND NOT is_self AS linked
       FROM people WHERE workspace_id = $1 AND id = $2 FOR SHARE`,
    [workspaceId, personId],
  );
  return rows[0]?.linked;
}

export async function upsertShare(
  tx: Tx,
  workspaceId: string,
  cardId: string,
  personId: string,
  showMovements: boolean,
): Promise<void> {
  await tx.query(
    `INSERT INTO prepaid_card_shares (workspace_id, card_id, person_id, show_movements)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (card_id, person_id) DO UPDATE SET show_movements = EXCLUDED.show_movements`,
    [workspaceId, cardId, personId, showMovements],
  );
}

export async function deleteShare(
  tx: Tx,
  workspaceId: string,
  cardId: string,
  personId: string,
): Promise<void> {
  await tx.query(
    'DELETE FROM prepaid_card_shares WHERE workspace_id = $1 AND card_id = $2 AND person_id = $3',
    [workspaceId, cardId, personId],
  );
}

/** Quantos movimentos o cartão tem ao todo. */
export async function countMovements(tx: Tx, workspaceId: string, cardId: string): Promise<number> {
  const { rows } = await tx.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM prepaid_movements WHERE workspace_id = $1 AND card_id = $2',
    [workspaceId, cardId],
  );
  return rows[0]!.n;
}
