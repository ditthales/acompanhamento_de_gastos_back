// Regras de negócio. Recebe o `tx` da transação e chama o repositório.
import type { Tx } from '../../db/tx.js';
import {
  addDays,
  addMonths,
  defaultEnd,
  defaultLabel,
  monthsBetween,
  statementDates,
  type IsoDate,
} from '../../lib/dates.js';
import { ApiError, businessRule, notFound } from '../../lib/errors.js';
import { findAccount, type AccountRow } from '../accounts/repository.js';
import { freezeBudgets } from '../budgets/repository.js';
import { applyGoalPlans } from '../goals/plan.js';
import { syncInstallments } from '../installments/sync.js';
import { applyRecurring } from '../recurring/apply.js';
import { carryBankBalance } from './bank-balance.js';
import {
  carryIntoNew,
  carryOut,
  carryTarget,
  countCarriedInto,
  lockCycleTransitions,
  pendingCarryovers,
  recordedCarryovers,
  undoCarryOut,
} from './carryover.js';
import { realignDueDates } from './realign.js';
import {
  closeCycle,
  findCycleSummaries,
  listChecklistItems,
  findExpenseAdjustments,
  listCategoryTotals,
  type ChecklistItemRow,
  reopenCycle as reopenCycleRow,
  countTransactionsOutside,
  findCycleForUpdate,
  listUnpaidStatementsOfCycle,
  updateCycle as updateCycleRow,
  updateStatementDates,
  findOpenCycleForUpdate,
  openCycle as openCycleRow,
  insertCycle,
  insertStatement,
  listPendingItems,
  listActiveCards,
  previousCycleEnd,
  findCycleContaining,
  findCycleWithNeighbors,
  listCyclesWithClosing,
  listCycles as listCycleRows,
  type CycleRow,
  listCyclePeopleBalances,
} from './repository.js';
import type {
  CyclePeopleBalancesBody,
  ClosedCycleBody,
  OpenCycleInput,
  UpdateCycleInput,
  UpdatedCycleBody,
  CreateCycleInput,
  CreatedCycleBody,
  CycleBody,
  CycleDetailBody,
  CycleListBody,
  CycleSuggestionBody,
  CycleRefBody,
  CycleSummaryBody,
  ChecklistItemBody,
  ChecklistQueryInput,
  CycleChecklistBody,
  CategoryTotalsBody,
  CategoryTotalsQueryInput,
  ListCyclesInput,
} from './schemas.js';

/** Linha de `cycles` → objeto Ciclo da API (datas `date` já chegam como string). */
export function toCycle(row: CycleRow): CycleBody {
  return {
    id: row.id,
    label: row.label,
    reference_month: row.reference_month,
    start_date: row.start_date,
    end_date: row.end_date,
    status: row.status,
    notes: row.notes,
    created_at: row.created_at.toISOString(),
    closed_at: row.closed_at ? row.closed_at.toISOString() : null,
  };
}

/** `GET {ws}/cycles/{id}` (BE-053): o ciclo e os vizinhos. Não existe no workspace: `404`. */
export async function getCycle(
  tx: Tx,
  workspaceId: string,
  cycleId: string,
): Promise<CycleDetailBody> {
  const row = await findCycleWithNeighbors(tx, workspaceId, cycleId);
  if (!row) throw notFound();
  return { ...toCycle(row), previous_id: row.previous_id, next_id: row.next_id };
}

/**
 * `GET {ws}/cycles/{id}/summary` (BE-058): o Resumo do mês (saldo no banco, falta receber, falta pagar,
 * saldo projetado e totais do checklist). Ciclo que não existe no workspace: `404`.
 */
export async function getCycleSummary(
  tx: Tx,
  workspaceId: string,
  cycleId: string,
): Promise<CycleSummaryBody> {
  const [row] = await findCycleSummaries(tx, workspaceId, [cycleId]);
  if (!row) throw notFound();
  return row;
}

/** O Resumo do mês de vários ciclos de uma vez, na ordem pedida. */
export async function getCycleSummaries(
  tx: Tx,
  workspaceId: string,
  cycleIds: string[],
): Promise<CycleSummaryBody[]> {
  const rows = await findCycleSummaries(tx, workspaceId, cycleIds);
  const byId = new Map(rows.map((row) => [row.cycle_id, row]));
  return cycleIds.flatMap((id) => byId.get(id) ?? []);
}

/** Linha do checklist → item da API, só com os campos extras do seu `item_kind`. */
function toChecklistItem(row: ChecklistItemRow): ChecklistItemBody {
  const base = {
    item_id: row.item_id,
    label: row.label,
    type: row.type,
    due_date: row.due_date,
    amount_cents: row.amount_cents,
    pending_cents: row.pending_cents,
    is_settled: row.is_settled,
  };
  switch (row.item_kind) {
    case 'statement':
      return {
        item_kind: 'statement',
        ...base,
        account_id: row.account_id!,
        custom_dates: row.custom_dates,
        settled_amount_cents: row.settled_amount_cents,
        status: row.statement_status!,
        carried_in_cents: row.carried_in_cents ?? 0,
        carried_out_cents: row.carried_out_cents ?? 0,
        closed_on: row.closed_on,
        projected_cents: row.projected_cents ?? 0,
      };
    case 'transaction':
      return {
        item_kind: 'transaction',
        ...base,
        account_id: row.account_id,
        category_id: row.category_id,
        custom_dates: row.custom_dates,
        recurring_template_id: row.recurring_template_id,
        custom_amount: row.custom_amount,
        installment_plan_id: row.installment_plan_id,
      };
    case 'receivable':
    case 'payable':
      return {
        item_kind: row.item_kind,
        ...base,
        owed_cents: row.owed_cents ?? 0,
        settled_cents: row.settled_cents ?? 0,
        received_cents: row.received_cents ?? 0,
        agreed_cents: row.agreed_cents,
        deferred_cents: row.deferred_cents ?? 0,
        carried_in_cents: row.carried_in_cents ?? 0,
        forecast_in_cents: row.forecast_in_cents ?? 0,
      };
    case 'goal_contribution':
      return {
        item_kind: 'goal_contribution',
        ...base,
        planned_cents: row.planned_cents ?? 0,
        deposited_cents: row.deposited_cents ?? 0,
      };
    case 'goal_withdrawal':
      return { item_kind: 'goal_withdrawal', ...base };
    case 'budget':
      return {
        item_kind: 'budget',
        ...base,
        category_id: row.category_id,
        limit_cents: row.limit_cents ?? 0,
        spent_cents: row.spent_cents ?? 0,
      };
  }
}

/**
 * `GET {ws}/cycles/{id}/checklist` (BE-059): o checklist do ciclo separado em `expenses` e
 * `incomes`, na ordem da consulta. Filtros `type` e `pending_only`. Ciclo inexistente: `404`.
 */
export async function getCycleChecklist(
  tx: Tx,
  workspaceId: string,
  cycleId: string,
  query: ChecklistQueryInput,
): Promise<CycleChecklistBody> {
  if (!(await findCycleWithNeighbors(tx, workspaceId, cycleId))) throw notFound();
  const rows = await listChecklistItems(tx, workspaceId, cycleId, {
    type: query.type,
    pendingOnly: query.pending_only,
  });
  const items = rows.map(toChecklistItem);
  return {
    expenses: items.filter((i) => i.type === 'expense'),
    incomes: items.filter((i) => i.type === 'income'),
  };
}

/**
 * `GET {ws}/cycles/{id}/category-totals` (BE-060): despesas por categoria (ou por categoria-pai),
 * ordenadas e com `percent` pelo valor do `share` escolhido, mais a fatia "Saldo positivo" do
 * resumo. `reconciliation` (BE-191) liga o total cheio ao total de despesas do resumo e não muda com
 * a consulta. Ciclo inexistente: `404`.
 */
export async function getCategoryTotals(
  tx: Tx,
  workspaceId: string,
  cycleId: string,
  query: CategoryTotalsQueryInput,
): Promise<CategoryTotalsBody> {
  const [summary] = await findCycleSummaries(tx, workspaceId, [cycleId]);
  if (!summary) throw notFound();
  const rows = await listCategoryTotals(tx, workspaceId, cycleId, query.group_by === 'parent');
  const adjustments = await findExpenseAdjustments(tx, workspaceId, cycleId);
  const value = (r: (typeof rows)[number]) =>
    query.share === 'mine' ? r.my_amount_cents : r.amount_cents;
  const total = rows.reduce((sum, r) => sum + value(r), 0);
  const items = rows
    .map((r) => ({
      category_id: r.category_id,
      code: r.category_id ? r.code : null,
      name: r.category_id ? r.name! : 'Sem categoria',
      color: r.category_id ? r.color : null,
      amount_cents: r.amount_cents,
      my_amount_cents: r.my_amount_cents,
      percent: total > 0 ? Math.round((value(r) / total) * 1000) / 1000 : 0,
    }))
    .sort(
      (a, b) =>
        (query.share === 'mine'
          ? b.my_amount_cents - a.my_amount_cents
          : b.amount_cents - a.amount_cents) || a.name.localeCompare(b.name, 'pt-BR'),
    );
  return {
    share: query.share,
    items,
    total_cents: total,
    positive_balance_cents: Math.max(summary.projected_balance_cents, 0),
    budget_reserved_cents: summary.budget_reserved_cents,
    reconciliation: {
      expenses_cents: rows.reduce((sum, r) => sum + r.amount_cents, 0),
      ...adjustments,
      total_expense_cents: summary.total_expense_cents,
    },
  };
}

/** `GET {ws}/cycles` (BE-050): mais novo primeiro, com filtros de estado e de mês. */
export async function listCycles(
  tx: Tx,
  workspaceId: string,
  query: ListCyclesInput,
): Promise<CycleListBody> {
  const rows = await listCycleRows(tx, workspaceId, query);
  return { items: rows.map(toCycle) };
}

function toCycleRef(row: CycleRow): CycleRefBody {
  return {
    id: row.id,
    label: row.label,
    reference_month: row.reference_month,
    status: row.status,
  };
}

/** Dia 1 do mês da data: `2027-03-15` → `2027-03-01`. */
const firstOfMonth = (date: IsoDate): IsoDate => `${date.slice(0, 8)}01`;

/**
 * `GET {ws}/cycles/suggest` (BE-051): em qual ciclo cai um lançamento com essa data e conta.
 * Exportado para BE-071 usar quando o lançamento chega sem `cycle_id`.
 *
 * - Sem cartão: o ciclo que contém `date`. Sem ele: `cycle: null`, `no_cycle_for_date`, com o dia 1
 *   do mês da data como palpite de `reference_month`.
 * - Cartão de crédito: o ciclo da fatura em que a compra entra (`suggestCardCycle`, BE-155).
 *
 * Conta inexistente no workspace (ou escondida pelo RLS): `422 INVALID_REFERENCE`.
 */
export async function suggestCycle(
  tx: Tx,
  workspaceId: string,
  date: IsoDate,
  accountId?: string,
): Promise<CycleSuggestionBody> {
  const account = accountId ? await findAccount(tx, workspaceId, accountId) : undefined;
  if (accountId && !account) {
    throw new ApiError(422, 'INVALID_REFERENCE', undefined, [
      { field: 'account_id', issue: 'not_found' },
    ]);
  }

  const base = await findCycleContaining(tx, workspaceId, date);
  if (account?.kind === 'credit_card') {
    const suggestion = await suggestCardCycle(tx, workspaceId, date, account, base);
    if (suggestion) return suggestion;
  }
  if (!base)
    return { cycle: null, reference_month: firstOfMonth(date), reason: 'no_cycle_for_date' };

  return {
    cycle: toCycleRef(base),
    reference_month: base.reference_month,
    reason: 'date_in_cycle',
  };
}

/** Quantos meses somar a `closing` para chegar à primeira fatura que fecha em `date` ou depois. */
function statementsAhead(closing: IsoDate, date: IsoDate): number {
  const n = Math.max(monthsBetween(date, closing), 0);
  return addMonths(closing, n) >= date ? n : n + 1;
}

/**
 * Ciclo de uma compra no cartão (BE-155): o primeiro cuja fatura fecha em `date` ou depois. Vale o
 * fechamento gravado na fatura; sem ela, o calculado; cartão sem dia de fechamento usa o fim do
 * ciclo. A fatura vence no ciclo, mas pode ter fechado antes de ele começar: por isso a compra pode
 * cair num ciclo que não contém a data (`after_card_closing`), e até pular um.
 *
 * O ciclo da fatura não existe: `cycle: null` com o mês dele, contado a partir do vizinho. Sem
 * nenhum ciclo por perto, `undefined` (vale o palpite de quem chamou).
 */
async function suggestCardCycle(
  tx: Tx,
  workspaceId: string,
  date: IsoDate,
  card: AccountRow,
  base: CycleRow | undefined,
): Promise<CycleSuggestionBody | undefined> {
  const cycles = (await listCyclesWithClosing(tx, workspaceId, card.id, addMonths(date, -2))).map(
    (cycle) => ({
      cycle,
      closing: cycle.closing_date ?? statementDates(cycle, card).closingDate ?? cycle.end_date,
    }),
  );
  const missing = (reference_month: IsoDate): CycleSuggestionBody => ({
    cycle: null,
    reference_month,
    reason: base ? 'after_card_closing' : 'no_cycle_for_date',
  });

  const index = cycles.findIndex((c) => c.closing >= date);
  if (index < 0) {
    const last = cycles.at(-1);
    if (!last) return undefined;
    return missing(addMonths(last.cycle.reference_month, statementsAhead(last.closing, date)));
  }

  const { cycle, closing } = cycles[index]!;
  // Sem o ciclo anterior, a compra pode ser de uma fatura que fechou antes desta.
  const previousMonth = addMonths(cycle.reference_month, -1);
  if (cycles[index - 1]?.cycle.reference_month !== previousMonth) {
    let back = 0;
    while (addMonths(closing, -(back + 1)) >= date) back++;
    if (back > 0) return missing(addMonths(cycle.reference_month, -back));
  }
  return {
    cycle: toCycleRef(cycle),
    reference_month: cycle.reference_month,
    reason: cycle.id === base?.id ? 'date_in_cycle' : 'after_card_closing',
  };
}

/**
 * Antes de abrir um ciclo (BE-052, BE-055): havendo outro `open`, fecha-o se `closeCurrent`, senão
 * `409 OPEN_CYCLE_EXISTS`. Fecha **antes** de abrir, por causa do índice único de `open`. Devolve
 * o ciclo que fechou; a passagem dos saldos dele (`carryForward`) fica com quem chamou.
 */
async function closeOpenCycle(
  tx: Tx,
  workspaceId: string,
  closeCurrent: boolean,
): Promise<CycleRow | undefined> {
  const current = await findOpenCycleForUpdate(tx, workspaceId);
  if (!current) return undefined;
  if (!closeCurrent) {
    throw new ApiError(409, 'OPEN_CYCLE_EXISTS', undefined, [
      { issue: 'open_cycle', cycle_id: current.id },
    ]);
  }
  await freezeBudgets(tx, workspaceId, current.id);
  return closeCycle(tx, workspaceId, current.id);
}

/** Passa o que resta do ciclo que fechou para o próximo não fechado, se houver (BE-113, BE-117). */
async function carryForward(tx: Tx, workspaceId: string, from: CycleRow): Promise<void> {
  const to = await carryTarget(tx, workspaceId, from.reference_month);
  if (to) await carryOut(tx, workspaceId, [from.id], to.id);
}

/**
 * `POST {ws}/cycles` (BE-052): abre um ciclo novo, o equivalente a "duplicar a aba". Tudo na
 * transação da requisição: se qualquer passo falhar, nada é criado.
 *
 * 1. `status = open` com outro aberto: `409 OPEN_CYCLE_EXISTS`, ou fecha o atual se
 *    `close_current` (antes do INSERT, por causa do índice único de `open`).
 * 2. Datas padrão: começa no dia seguinte ao fim do ciclo anterior (ou no `reference_month`) e
 *    termina um mês depois, menos um dia; nome padrão como as abas.
 * 3. Uma fatura por cartão ativo, os recorrentes do mês (BE-094), as parcelas do mês (BE-087) e o
 *    aporte de cada reserva ativa (BE-126).
 * 4. Os saldos das pessoas (BE-113) e os restos de fatura (BE-117) que estavam presos em ciclos
 *    fechados anteriores, inclusive os do ciclo que `close_current` acabou de fechar.
 * 5. Aberto: o saldo no banco do último ciclo que fechou (BE-194).
 */
export async function createCycle(
  tx: Tx,
  workspaceId: string,
  input: CreateCycleInput,
): Promise<CreatedCycleBody> {
  await lockCycleTransitions(tx, workspaceId);
  const closed =
    input.status === 'open'
      ? await closeOpenCycle(tx, workspaceId, input.close_current)
      : undefined;

  const previousEnd = input.start_date
    ? undefined
    : await previousCycleEnd(tx, workspaceId, input.reference_month);
  const start = input.start_date ?? (previousEnd ? addDays(previousEnd, 1) : input.reference_month);
  const end = input.end_date ?? defaultEnd(start);
  if (end < start) {
    throw new ApiError(400, 'VALIDATION_ERROR', undefined, [
      { field: 'end_date', issue: 'must not be before start_date' },
    ]);
  }

  const row = await insertCycle(tx, workspaceId, {
    id: input.id,
    label: input.label ?? defaultLabel(start, end),
    reference_month: input.reference_month,
    start_date: start,
    end_date: end,
    status: input.status,
    notes: input.notes ?? null,
  });

  let statements = 0;
  for (const card of await listActiveCards(tx, workspaceId)) {
    const inserted = await insertStatement(tx, workspaceId, {
      accountId: card.id,
      cycleId: row.id,
      ...statementDates(row, card),
    });
    if (inserted) statements++;
  }
  const recurring = await applyRecurring(tx, { wsId: workspaceId, cycleId: row.id });
  const installments = await syncInstallments(tx, { wsId: workspaceId, cycleId: row.id });
  const goals = await applyGoalPlans(tx, { wsId: workspaceId, cycleId: row.id });
  if (closed) await carryForward(tx, workspaceId, closed);
  await carryIntoNew(tx, workspaceId, row);
  if (row.status === 'open') await carryBankBalance(tx, workspaceId, row.id, closed?.id);

  return {
    cycle: toCycle(row),
    generated: {
      statements,
      recurring_transactions: recurring,
      installment_transactions: installments.created,
      goal_contributions: goals,
      carryovers: await countCarriedInto(tx, workspaceId, row.id),
    },
  };
}

/**
 * `PATCH {ws}/cycles/{id}` (BE-054): edita `label`, `notes` e as datas.
 *
 * - Ciclo `closed`: só `label` e `notes` (datas dão `409 CYCLE_CLOSED`).
 * - Datas que cruzam outro ciclo: `409 CYCLE_OVERLAP` (pelo banco); fim antes do início: `400`.
 * - Datas mudaram: recalcula `closing_date`/`due_date` das faturas **não pagas** do ciclo e as datas
 *   dos lançamentos pendentes que vieram de recorrente ou parcelamento (`realignDueDates`, BE-156).
 *   Depois conta os lançamentos que ficaram fora do intervalo (não são movidos).
 */
export async function updateCycle(
  tx: Tx,
  workspaceId: string,
  cycleId: string,
  input: UpdateCycleInput,
): Promise<UpdatedCycleBody> {
  const current = await findCycleForUpdate(tx, workspaceId, cycleId);
  if (!current) throw notFound();

  const datesChanged = input.start_date !== undefined || input.end_date !== undefined;
  if (datesChanged && current.status === 'closed') {
    throw new ApiError(409, 'CYCLE_CLOSED', undefined, [
      { field: input.start_date !== undefined ? 'start_date' : 'end_date', issue: 'cycle_closed' },
    ]);
  }
  const start = input.start_date ?? current.start_date;
  const end = input.end_date ?? current.end_date;
  if (end < start) {
    throw new ApiError(400, 'VALIDATION_ERROR', undefined, [
      { field: 'end_date', issue: 'must not be before start_date' },
    ]);
  }

  const row = await updateCycleRow(tx, workspaceId, cycleId, input);

  let outside = 0;
  let dueDates = 0;
  if (datesChanged) {
    for (const st of await listUnpaidStatementsOfCycle(tx, workspaceId, cycleId)) {
      const dates = statementDates(row, st);
      await updateStatementDates(tx, workspaceId, st.id, dates);
      if (dates.dueDate !== st.due_date) dueDates++;
    }
    dueDates += await realignDueDates(tx, workspaceId, cycleId, current, row);
    outside = await countTransactionsOutside(tx, workspaceId, cycleId, start, end);
  }

  return { ...toCycle(row), transactions_outside_range: outside, due_dates_updated: dueDates };
}

/**
 * `POST {ws}/cycles/{id}/open` (BE-055): torna um ciclo `planned` o atual. Já `open`: devolve como
 * está. `closed`: `422 BUSINESS_RULE` (`use_reopen`). Outro aberto: `409 OPEN_CYCLE_EXISTS`, ou
 * fecha-o com `close_current`, e os saldos dele passam para o próximo não fechado (BE-113). O saldo no
 * banco segue para o ciclo que abre (BE-194).
 */
export async function openCycle(
  tx: Tx,
  workspaceId: string,
  cycleId: string,
  input: OpenCycleInput,
): Promise<CycleBody> {
  await lockCycleTransitions(tx, workspaceId);
  const cycle = await findCycleForUpdate(tx, workspaceId, cycleId);
  if (!cycle) throw notFound();
  if (cycle.status === 'open') return toCycle(cycle);
  if (cycle.status === 'closed') throw businessRule('use_reopen');
  const closed = await closeOpenCycle(tx, workspaceId, input?.close_current ?? false);
  if (closed) await carryForward(tx, workspaceId, closed);
  const opened = await openCycleRow(tx, workspaceId, cycleId);
  await carryBankBalance(tx, workspaceId, cycleId, closed?.id);
  return toCycle(opened);
}

/**
 * `POST {ws}/cycles/{id}/close` (BE-056): fecha o ciclo (`closed`, `closed_at`). Itens pendentes
 * no checklist não impedem: vêm em `pending_items` para o frontend avisar. `dryRun` só devolve o
 * mesmo, sem fechar. Já fechado: devolve como está (idempotente). O `FOR UPDATE` serializa com as
 * escritas no ciclo (a guarda de BE-064 usa `FOR SHARE`).
 *
 * O saldo de cada pessoa (BE-113) e o resto de cada fatura paga em parte (BE-117) passam para o
 * próximo ciclo não fechado e vêm em `carryovers`, não em `pending_items`. Sem próximo ciclo,
 * `to_cycle` é `null` e eles passam quando ele for criado.
 *
 * O aporte não feito numa reserva vem em `pending_items` e **não** passa para o ciclo seguinte
 * (BE-126).
 *
 * Os limites padrão dos orçamentos ficam gravados no ciclo (BE-121).
 */
export async function closeCycleById(
  tx: Tx,
  workspaceId: string,
  cycleId: string,
  dryRun: boolean,
): Promise<ClosedCycleBody> {
  await lockCycleTransitions(tx, workspaceId);
  const cycle = await findCycleForUpdate(tx, workspaceId, cycleId);
  if (!cycle) throw notFound();
  const pending = await listPendingItems(tx, workspaceId, cycleId);
  if (cycle.status === 'closed') {
    const carryovers = [
      ...(await recordedCarryovers(tx, workspaceId, cycleId)),
      ...(await pendingCarryovers(tx, workspaceId, cycleId, null)),
    ];
    return { cycle: toCycle(cycle), pending_items: pending, carryovers };
  }

  const to = await carryTarget(tx, workspaceId, cycle.reference_month);
  const carryovers = await pendingCarryovers(tx, workspaceId, cycleId, to ?? null);
  if (dryRun) return { cycle: toCycle(cycle), pending_items: pending, carryovers };
  if (to) await carryOut(tx, workspaceId, [cycleId], to.id);
  await freezeBudgets(tx, workspaceId, cycleId);
  const row = await closeCycle(tx, workspaceId, cycleId);
  return { cycle: toCycle(row), pending_items: pending, carryovers };
}

/**
 * `POST {ws}/cycles/{id}/reopen` (BE-057): reabre um ciclo `closed` para correção. Ele volta como
 * `planned` (não `open`, para não disputar com o ciclo atual) e `closed_at = null`. Ciclo que não
 * está fechado: `422 BUSINESS_RULE` (`not_closed`). Fechar de novo usa BE-056. Os saldos que
 * tinham passado para frente voltam (BE-113); se foram para um ciclo hoje fechado,
 * `422 carryover_in_closed_cycle` com o `cycle_id`.
 */
export async function reopenCycle(
  tx: Tx,
  workspaceId: string,
  cycleId: string,
): Promise<CycleBody> {
  await lockCycleTransitions(tx, workspaceId);
  const cycle = await findCycleForUpdate(tx, workspaceId, cycleId);
  if (!cycle) throw notFound();
  if (cycle.status !== 'closed') throw businessRule('not_closed');
  await undoCarryOut(tx, workspaceId, cycleId);
  return toCycle(await reopenCycleRow(tx, workspaceId, cycleId));
}

/**
 * `GET {ws}/cycles/{id}/people-balances` (BE-104): quanto cada pessoa me deve neste ciclo e o que
 * ficou dos ciclos anteriores (`previous_balance_cents`). Ciclo inexistente: `404`.
 */
export async function getCyclePeopleBalances(
  tx: Tx,
  workspaceId: string,
  cycleId: string,
): Promise<CyclePeopleBalancesBody> {
  if (!(await findCycleWithNeighbors(tx, workspaceId, cycleId))) throw notFound();
  return { items: await listCyclePeopleBalances(tx, workspaceId, cycleId) };
}
