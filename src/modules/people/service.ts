// Regras de negócio. Recebe o `tx` da transação e chama o repositório.
import type { Tx } from '../../db/tx.js';
import { insertPerson, listPeople as listPeopleRows, type PersonRow } from './repository.js';
import type { CreatePersonInput, ListPeopleInput, PersonBody, PersonListBody } from './schemas.js';

/** Linha do banco → `Person` da API (`archived_at` em ISO 8601). Usado por todas as rotas. */
export function toPerson(row: PersonRow): PersonBody {
  return {
    id: row.id,
    name: row.name,
    is_self: row.is_self,
    notes: row.notes,
    archived_at: row.archived_at ? row.archived_at.toISOString() : null,
  };
}

/** `GET {ws}/people` (BE-023): pessoas do workspace, incluindo "eu", com o saldo total. */
export async function listPeople(
  tx: Tx,
  workspaceId: string,
  query: ListPeopleInput,
): Promise<PersonListBody> {
  const rows = await listPeopleRows(tx, workspaceId, query.include_archived);
  return { items: rows.map((row) => ({ ...toPerson(row), balance_cents: row.balance_cents })) };
}

/** `POST {ws}/people` (BE-024): cadastra uma pessoa (nunca "eu"). */
export async function createPerson(
  tx: Tx,
  workspaceId: string,
  input: CreatePersonInput,
): Promise<PersonBody> {
  return toPerson(await insertPerson(tx, workspaceId, input));
}
