// Regras de negócio. Recebe o `tx` da transação e chama o repositório.
import type { Tx } from '../../db/tx.js';
import { businessRule, notFound } from '../../lib/errors.js';
import {
  activeRulesUsingPerson,
  archivePerson as archivePersonRow,
  findPerson,
  insertPerson,
  listPeople as listPeopleRows,
  openBalance,
  updatePerson as updatePersonRow,
  type PersonRow,
} from './repository.js';
import type {
  ArchivePersonPreviewBody,
  CreatePersonInput,
  ListPeopleInput,
  PersonBody,
  PersonListBody,
  UpdatePersonInput,
} from './schemas.js';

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

/**
 * `PATCH {ws}/people/{id}` (BE-025): renomeia, edita notas ou desarquiva (`archived: false`).
 * Pessoa inexistente ou de outro workspace → `404 NOT_FOUND`.
 */
export async function updatePerson(
  tx: Tx,
  workspaceId: string,
  personId: string,
  input: UpdatePersonInput,
): Promise<PersonBody> {
  const row = await updatePersonRow(tx, workspaceId, personId, {
    name: input.name,
    notes: input.notes,
    archived_at: input.archived === false ? null : undefined,
  });
  if (!row) throw notFound();
  return toPerson(row);
}

/**
 * `DELETE {ws}/people/{id}` (BE-026): arquiva a pessoa. Com `dryRun`, não arquiva e devolve o
 * saldo em aberto e as regras ativas que a usam, para o frontend confirmar antes (inclusive para
 * "eu": quem recusa é o `DELETE` real). Sem `dryRun`, devolve `undefined` depois de arquivar.
 *
 * Erros: inexistente ou de outro workspace → `404 NOT_FOUND`; "eu" → `422 self_person`; em regra
 * ativa → `422 used_in_split_rule` com `split_rule_ids`. Saldo em aberto não impede.
 */
export async function archivePerson(
  tx: Tx,
  workspaceId: string,
  personId: string,
  dryRun: boolean,
): Promise<ArchivePersonPreviewBody | undefined> {
  const person = await findPerson(tx, workspaceId, personId);
  if (!person) throw notFound();
  const rules = await activeRulesUsingPerson(tx, workspaceId, personId);
  if (dryRun) {
    return {
      open_balance_cents: await openBalance(tx, workspaceId, personId),
      split_rules: rules,
    };
  }
  if (person.is_self) throw businessRule('self_person');
  if (rules.length) throw businessRule('used_in_split_rule', { split_rule_ids: rules });
  await archivePersonRow(tx, workspaceId, personId);
  return undefined;
}
