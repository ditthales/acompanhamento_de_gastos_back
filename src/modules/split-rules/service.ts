// Regras de negócio. Recebe o `tx` da transação e chama o repositório.
import type { Tx } from '../../db/tx.js';
import { ApiError, businessRule, notFound, type ErrorDetail } from '../../lib/errors.js';
import { splitAmount, weightsFromRule } from '../../lib/money.js';
import { currentReferenceMonth } from '../cycles/repository.js';
import { replaceShares } from './shares.js';
import {
  activeInstallmentPlanIdsByRule,
  activeRecurringIdsByRule,
  archiveRule,
  deleteParticipants,
  findPeople,
  findRule,
  insertParticipants,
  insertRule,
  listRules,
  lockRule,
  ruleUsage,
  transactionsToReapply,
  updateRule,
  type ParticipantToSave,
  type PersonRefRow,
  type SplitRuleRow,
} from './repository.js';
import type {
  CreateSplitRuleInput,
  ListSplitRulesInput,
  ParticipantInput,
  PreviewSplitInput,
  SplitMethodValue,
  SplitRuleBody,
  SplitRuleDetailBody,
  SplitRuleListBody,
  SplitPreviewBody,
  UpdateSplitRuleInput,
  UpdatedSplitRuleBody,
} from './schemas.js';

/** Arredonda a proporção a 6 casas: só exibição; o cálculo das partes é em BE-045. */
const round6 = (n: number) => Math.round(n * 1e6) / 1e6;

/**
 * Linha do banco → `SplitRule` da API (`archived_at` em ISO 8601, `ratio` com 6 casas). Regra por
 * renda com todas as rendas zero não tem proporção (`NULLIF` no banco): vira `0`.
 */
export function toSplitRule(row: SplitRuleRow): SplitRuleBody {
  return {
    id: row.id,
    name: row.name,
    method: row.method,
    archived_at: row.archived_at ? row.archived_at.toISOString() : null,
    participants: row.participants.map((p) => ({
      person_id: p.person_id,
      person_name: p.person_name,
      is_self: p.is_self,
      percent: p.percent,
      income_cents: p.income_cents,
      ratio: round6(p.ratio ?? 0),
    })),
  };
}

/** `GET {ws}/split-rules` (BE-040): regras com participantes e proporções. */
export async function listSplitRules(
  tx: Tx,
  workspaceId: string,
  query: ListSplitRulesInput,
): Promise<SplitRuleListBody> {
  const rows = await listRules(tx, workspaceId, query.include_archived);
  return { items: rows.map(toSplitRule) };
}

/** O que `validateRule` precisa saber de cada pessoa, por `person_id`. */
export type PeopleMap = Map<string, { is_self: boolean; archived: boolean }>;

/** Tolerância da soma dos percentuais (`numeric(7,4)`). */
const PERCENT_TOLERANCE = 0.0001;

/**
 * Valida uma regra de divisão (função pura; BE-041 e BE-043). Pessoa que não existe no workspace
 * dá `422 INVALID_REFERENCE`, um item por pessoa. Senão, junta **todos** os problemas de negócio
 * num só `422 BUSINESS_RULE`, um item por problema, nesta ordem: `person_archived`,
 * `percent_missing`, `income_missing`, `percent_sum`, `income_zero`, `min_participants`,
 * `self_required`. Em `percent`, "eu" pode ficar de fora (equivale a 0%).
 */
export function validateRule(
  method: SplitMethodValue,
  participants: ParticipantInput[],
  people: PeopleMap,
): void {
  const field = (i: number, name: string) => `participants.${i}.${name}`;

  const missing: ErrorDetail[] = [];
  participants.forEach((p, i) => {
    if (!people.has(p.person_id))
      missing.push({ field: field(i, 'person_id'), issue: 'not_found' });
  });
  if (missing.length > 0) throw new ApiError(422, 'INVALID_REFERENCE', undefined, missing);

  const problems: ErrorDetail[] = [];
  participants.forEach((p, i) => {
    if (people.get(p.person_id)!.archived) {
      problems.push({ field: field(i, 'person_id'), issue: 'person_archived' });
    }
  });
  if (method === 'percent') {
    participants.forEach((p, i) => {
      if (p.percent === undefined)
        problems.push({ field: field(i, 'percent'), issue: 'percent_missing' });
    });
  }
  if (method === 'income_proportional') {
    participants.forEach((p, i) => {
      if (p.income_cents === undefined) {
        problems.push({ field: field(i, 'income_cents'), issue: 'income_missing' });
      }
    });
  }
  if (method === 'percent' && participants.every((p) => p.percent !== undefined)) {
    const sum = participants.reduce((s, p) => s + p.percent!, 0);
    if (Math.abs(sum - 100) > PERCENT_TOLERANCE) {
      problems.push({ field: 'participants', issue: 'percent_sum', sum: round4(sum) });
    }
  }
  if (method === 'income_proportional' && participants.every((p) => p.income_cents !== undefined)) {
    if (participants.reduce((s, p) => s + p.income_cents!, 0) === 0) {
      problems.push({ field: 'participants', issue: 'income_zero' });
    }
  }
  if (method !== 'percent' && participants.length < 2) {
    problems.push({ field: 'participants', issue: 'min_participants', min: 2 });
  }
  if (method !== 'percent' && !participants.some((p) => people.get(p.person_id)!.is_self)) {
    problems.push({ field: 'participants', issue: 'self_required' });
  }
  if (problems.length > 0) throw new ApiError(422, 'BUSINESS_RULE', undefined, problems);
}

const round4 = (n: number) => Math.round(n * 1e4) / 1e4;

/** Mapa `person_id → { is_self, archived }` a partir das linhas do banco. */
export function toPeopleMap(rows: PersonRefRow[]): PeopleMap {
  return new Map(rows.map((r) => [r.id, { is_self: r.is_self, archived: r.archived }]));
}

/** Só o campo do método vai para o banco; o outro vira `NULL`. */
export function toParticipantsToSave(
  method: SplitMethodValue,
  participants: ParticipantInput[],
): ParticipantToSave[] {
  return participants.map((p) => ({
    person_id: p.person_id,
    percent: method === 'percent' ? p.percent! : null,
    income_cents: method === 'income_proportional' ? p.income_cents! : null,
  }));
}

/**
 * `POST {ws}/split-rules` (BE-041): valida (`validateRule`), grava a regra e os participantes na
 * mesma transação e devolve a regra como o `GET` (com `ratio`).
 */
export async function createSplitRule(
  tx: Tx,
  workspaceId: string,
  input: CreateSplitRuleInput,
): Promise<SplitRuleBody> {
  const ids = input.participants.map((p) => p.person_id);
  const people = toPeopleMap(await findPeople(tx, workspaceId, ids));
  validateRule(input.method, input.participants, people);

  const ruleId = await insertRule(tx, workspaceId, input);
  await insertParticipants(
    tx,
    workspaceId,
    ruleId,
    toParticipantsToSave(input.method, input.participants),
  );
  return toSplitRule((await findRule(tx, workspaceId, ruleId))!);
}

/**
 * `GET {ws}/split-rules/{id}` (BE-042): a regra (arquivada também) mais `usage`, quantos
 * parcelamentos e recorrentes ativos no mês atual (`currentReferenceMonth`) a usam. Inexistente ou
 * de outro workspace → `404 NOT_FOUND`.
 */
export async function getSplitRule(
  tx: Tx,
  workspaceId: string,
  ruleId: string,
): Promise<SplitRuleDetailBody> {
  const row = await findRule(tx, workspaceId, ruleId);
  if (!row) throw notFound();
  const month = await currentReferenceMonth(tx, workspaceId);
  return { ...toSplitRule(row), usage: await ruleUsage(tx, workspaceId, ruleId, month) };
}

/**
 * `GET {ws}/split-rules/{id}/preview` (BE-045): como `amount_cents` seria dividido pela regra, com
 * o mesmo `splitAmount` que grava as partes. Todas as pessoas da regra aparecem, inclusive com
 * parte 0; a de "eu" é o resto. Inexistente ou de outro workspace → `404 NOT_FOUND`.
 */
export async function previewSplitRule(
  tx: Tx,
  workspaceId: string,
  ruleId: string,
  query: PreviewSplitInput,
): Promise<SplitPreviewBody> {
  const rule = await findRule(tx, workspaceId, ruleId);
  if (!rule) throw notFound();
  const { others, myAmountCents } = splitAmount(
    query.amount_cents,
    weightsFromRule(rule.method, rule.participants),
  );
  const byPerson = new Map(others.map((o) => [o.personId, o.amountCents]));
  return {
    amount_cents: query.amount_cents,
    shares: rule.participants.map((p) => ({
      person_id: p.person_id,
      person_name: p.person_name,
      is_self: p.is_self,
      amount_cents: p.is_self ? myAmountCents : (byPerson.get(p.person_id) ?? 0),
    })),
    my_amount_cents: myAmountCents,
  };
}

/**
 * `PATCH {ws}/split-rules/{id}` (BE-043), numa transação:
 *
 * 1. trava a regra (`404 NOT_FOUND` se não existe no workspace);
 * 2. trocar `method` sem mandar `participants` → `400` (o dado de cada um depende do método);
 * 3. com `participants`, valida com `validateRule` (método novo ou atual) e troca a lista inteira;
 * 4. grava nome, método e o desarquivamento (`archived: false`);
 * 5. com `reapply_to_open_cycles`, recalcula com `replaceShares` as partes dos lançamentos da
 *    regra em ciclos `open` e `planned` e devolve `reapplied_transactions`. Os de ciclos `closed`
 *    nunca mudam; sem a opção, nenhum lançamento muda. Se um deles foi pago por outra pessoa e a
 *    regra tem um terceiro (nem eu, nem quem pagou), nada muda: `422 third_party_share`, com
 *    `transaction_ids` (BE-111).
 */
export async function updateSplitRule(
  tx: Tx,
  workspaceId: string,
  ruleId: string,
  input: UpdateSplitRuleInput,
): Promise<UpdatedSplitRuleBody> {
  const current = await lockRule(tx, workspaceId, ruleId);
  if (!current) throw notFound();

  const method = input.method ?? current.method;
  if (method !== current.method && !input.participants) {
    throw new ApiError(400, 'VALIDATION_ERROR', undefined, [
      { field: 'participants', issue: 'required when method changes' },
    ]);
  }

  if (input.participants) {
    const ids = input.participants.map((p) => p.person_id);
    const people = toPeopleMap(await findPeople(tx, workspaceId, ids));
    validateRule(method, input.participants, people);
    await deleteParticipants(tx, workspaceId, ruleId);
    await insertParticipants(
      tx,
      workspaceId,
      ruleId,
      toParticipantsToSave(method, input.participants),
    );
  }

  await updateRule(tx, workspaceId, ruleId, {
    name: input.name,
    method: input.method,
    unarchive: input.archived === false,
  });

  let reapplied: number | undefined;
  if (input.reapply_to_open_cycles) {
    const transactions = await transactionsToReapply(tx, workspaceId, ruleId);
    const others = (await findRule(tx, workspaceId, ruleId))!.participants.filter(
      (p) => !p.is_self,
    );
    const blocked = transactions.filter(
      (t) => t.paid_by_person_id && others.some((p) => p.person_id !== t.paid_by_person_id),
    );
    if (blocked.length > 0) {
      throw businessRule('third_party_share', {
        field: 'participants',
        transaction_ids: blocked.map((t) => t.id),
      });
    }
    for (const t of transactions) {
      await replaceShares(tx, workspaceId, t.id, t.amount_cents, ruleId);
    }
    reapplied = transactions.length;
  }

  const rule = toSplitRule((await findRule(tx, workspaceId, ruleId))!);
  return reapplied === undefined ? rule : { ...rule, reapplied_transactions: reapplied };
}

/**
 * `DELETE {ws}/split-rules/{id}` (BE-044): arquiva a regra. Usada por parcelamento ou recorrente
 * **ativo** no mês atual (`currentReferenceMonth`, critério de `shared/active.ts`) →
 * `422 BUSINESS_RULE` (`issue: "rule_in_use"`, com `installment_plan_ids` e
 * `recurring_template_ids`). Lançamentos antigos mantêm a referência. Já arquivada: nada muda
 * (idempotente). Inexistente ou de outro workspace → `404 NOT_FOUND`.
 */
export async function archiveSplitRule(tx: Tx, workspaceId: string, ruleId: string): Promise<void> {
  const rule = await lockRule(tx, workspaceId, ruleId);
  if (!rule) throw notFound();
  if (rule.archived_at) return;

  const month = await currentReferenceMonth(tx, workspaceId);
  const plans = await activeInstallmentPlanIdsByRule(tx, workspaceId, ruleId, month);
  const recurring = await activeRecurringIdsByRule(tx, workspaceId, ruleId, month);
  if (plans.length || recurring.length) {
    throw businessRule('rule_in_use', {
      installment_plan_ids: plans,
      recurring_template_ids: recurring,
    });
  }
  await archiveRule(tx, workspaceId, ruleId);
}
