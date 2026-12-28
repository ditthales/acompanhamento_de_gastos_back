// Quem mais vê cada cartão pré-pago (BE-205, D-049). Só o dono do espaço chega aqui.
import type { Tx } from '../../db/tx.js';
import { businessRule, notFound } from '../../lib/errors.js';
import {
  deleteShare,
  findCard,
  findCardForUpdate,
  isLinkedPerson,
  listCardShares,
  upsertShare,
} from './repository.js';
import type { CardShareBody, CardShareListBody } from './schemas.js';

/** `GET {ws}/prepaid-cards/{id}/shares`: todas as pessoas ligadas, com ou sem acesso. */
export async function listShares(
  tx: Tx,
  workspaceId: string,
  cardId: string,
): Promise<CardShareListBody> {
  if (!(await findCard(tx, workspaceId, cardId))) throw notFound();
  return { items: await listCardShares(tx, workspaceId, cardId) };
}

/**
 * `PUT {ws}/prepaid-cards/{id}/shares/{personId}`: compartilha ou muda o que ela vê. Pessoa sem usuário
 * ligado: `422 person_not_linked`. Cartão arquivado: `422 archived_reference`.
 */
export async function putShare(
  tx: Tx,
  workspaceId: string,
  cardId: string,
  personId: string,
  showMovements: boolean,
): Promise<CardShareBody> {
  const card = await findCardForUpdate(tx, workspaceId, cardId);
  if (!card) throw notFound();
  if (card.archived_at) throw businessRule('archived_reference');
  const linked = await isLinkedPerson(tx, workspaceId, personId);
  if (linked === undefined) throw notFound();
  if (!linked) throw businessRule('person_not_linked', { field: 'personId' });
  await upsertShare(tx, workspaceId, cardId, personId, showMovements);
  const shares = await listCardShares(tx, workspaceId, cardId);
  return shares.find((s) => s.person_id === personId)!;
}

/** `DELETE {ws}/prepaid-cards/{id}/shares/{personId}`: tira o acesso. Já não havia: nada muda. */
export async function removeShare(
  tx: Tx,
  workspaceId: string,
  cardId: string,
  personId: string,
): Promise<void> {
  if (!(await findCard(tx, workspaceId, cardId))) throw notFound();
  await deleteShare(tx, workspaceId, cardId, personId);
}
