// Regras de negócio. Recebe o `tx` da transação e chama o repositório.
import type { Tx } from '../../db/tx.js';
import { businessRule, notFound } from '../../lib/errors.js';
import { listPersonCycleSettlements } from '../settlements/repository.js';
import { toSettlementBody } from '../settlements/service.js';
import {
  activeRulesUsingPerson,
  archivePerson as archivePersonRow,
  cycleExists,
  findPerson,
  insertPerson,
  listPeople as listPeopleRows,
  listPersonCycleBalances,
  listPersonCarryovers,
  listPersonCycleShares,
  listPersonEntries,
  listPersonPaidTransactions,
  openBalance,
  updatePerson as updatePersonRow,
  type PersonEntryRow,
  type PersonRow,
} from './repository.js';
import type {
  ArchivePersonPreviewBody,
  CreatePersonInput,
  ListPeopleInput,
  PersonBalancesBody,
  PersonBalancesInput,
  PersonBody,
  PersonListBody,
  UpdatePersonInput,
} from './schemas.js';

/** Linha de `person_entries` → item de `incomes` ou `expenses` do extrato. */
const toPersonEntry = (e: PersonEntryRow) => ({
  transaction_id: e.transaction_id,
  description: e.description,
  occurred_on: e.occurred_on,
  due_date: e.due_date,
  amount_cents: e.amount_cents,
  is_settled: e.is_settled,
  installment_number: e.installment_number,
  installments_count: e.installments_count,
  is_recurring: e.is_recurring,
});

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

/**
 * `GET {ws}/people/{id}/balances` (BE-103): o extrato da pessoa (arquivada também), ciclo a ciclo.
 * `total_balance_cents` soma todos os ciclos, antes do filtro `include_zero` (ciclo com saldo 0 não
 * muda a soma). Com `cycle_id`, `detail` traz as partes, o que ela pagou, as receitas e despesas com ela, os acertos e as transferências daquele ciclo. Pessoa ou
 * ciclo que não existem: `404`.
 */
export async function personBalances(
  tx: Tx,
  workspaceId: string,
  personId: string,
  query: PersonBalancesInput,
): Promise<PersonBalancesBody> {
  const person = await findPerson(tx, workspaceId, personId);
  if (!person) throw notFound();

  const cycles = await listPersonCycleBalances(tx, workspaceId, personId, query.include_zero);
  const result: PersonBalancesBody = {
    person: { id: person.id, name: person.name },
    total_balance_cents: await openBalance(tx, workspaceId, personId),
    cycles,
  };

  if (query.cycle_id) {
    if (!(await cycleExists(tx, workspaceId, query.cycle_id))) throw notFound();
    const entries = await listPersonEntries(tx, workspaceId, personId, query.cycle_id);
    const ofType = (type: 'income' | 'expense') =>
      entries.filter((e) => e.type === type).map(toPersonEntry);
    result.detail = {
      cycle_id: query.cycle_id,
      shares: await listPersonCycleShares(tx, workspaceId, personId, query.cycle_id),
      settlements: (
        await listPersonCycleSettlements(tx, workspaceId, personId, query.cycle_id)
      ).map(toSettlementBody),
      paid_by_person: await listPersonPaidTransactions(tx, workspaceId, personId, query.cycle_id),
      incomes: ofType('income'),
      expenses: ofType('expense'),
      carryovers: await listPersonCarryovers(tx, workspaceId, personId, query.cycle_id),
    };
  }
  return result;
}
