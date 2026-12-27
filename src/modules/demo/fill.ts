import type { Tx } from '../../db/tx.js';
import { addDays, type IsoDate } from '../../lib/dates.js';
import { CreateAccountBody } from '../accounts/schemas.js';
import { createAccount } from '../accounts/service.js';
import { putBudget, setBudgetClosed } from '../budgets/service.js';
import { ListCategoriesQuery } from '../categories/schemas.js';
import { listCategories } from '../categories/service.js';
import { putAgreement } from '../cycles/agreement.js';
import { putBankBalance } from '../cycles/bank-balance.js';
import { CreateCycleBody } from '../cycles/schemas.js';
import { createCycle, openCycle } from '../cycles/service.js';
import { listCycleStatements, settleStatement } from '../cycles/statements.js';
import { createMovement } from '../goals/movements.js';
import { CreateGoalBody, CreateGoalMovementBody } from '../goals/schemas.js';
import { createGoal } from '../goals/service.js';
import { CreateInstallmentPlanBody } from '../installments/schemas.js';
import { createPlan } from '../installments/service.js';
import { createPerson, listPeople } from '../people/service.js';
import { CreateRecurringTemplateBody } from '../recurring/schemas.js';
import { createTemplate } from '../recurring/service.js';
import { CreateSettlementBody } from '../settlements/schemas.js';
import { createSettlement } from '../settlements/service.js';
import { CreatePrepaidCardBody, CreatePrepaidMovementBody } from '../prepaid/schemas.js';
import { createMovement as createPrepaidMovement } from '../prepaid/movements.js';
import { createCard } from '../prepaid/service.js';
import { createSplitRule } from '../split-rules/service.js';
import {
  CreateTransactionBody,
  ListTransactionsQuery,
  UpdateTransactionBody,
} from '../transactions/schemas.js';
import {
  createTransaction,
  listTransactions,
  settleTransaction,
  updateTransaction,
} from '../transactions/service.js';
import {
  ACCOUNTS,
  BANK_BALANCE_CENTS,
  BUDGETS,
  ENTRIES,
  GOALS,
  INSTALLMENTS,
  PEOPLE,
  PREPAID,
  RAFAEL_IN_CURRENT,
  RECURRING,
  SPLIT_RULE,
} from './data.js';
import { CLOSED_CYCLES, demoCycles } from './dates.js';

interface Ids {
  accounts: Map<string, string>;
  people: Map<string, string>;
  categories: Map<string, string>;
  goals: Map<string, string>;
  ruleId: string;
}

interface Cycle {
  id: string;
  start_date: IsoDate;
  end_date: IsoDate;
}

const get = (map: Map<string, string>, key: string): string => {
  const id = map.get(key);
  if (!id) throw new Error(`Demonstração: "${key}" não foi cadastrado`);
  return id;
};

/**
 * Preenche um espaço recém-criado com os dados de `data.ts`, vistos de `today`. Tudo passa pelos
 * serviços das rotas, nunca por `INSERT` direto: valem as regras do app, e uma mudança que quebre a
 * demonstração aparece nos testes. A transação precisa ter `app.user_id`.
 */
export async function fill(tx: Tx, ws: string, today: IsoDate): Promise<void> {
  const dates = demoCycles(today);
  const current = dates[CLOSED_CYCLES]!;
  /** O dia do mês que cai `day` dias depois do início do ciclo atual. */
  const dayOfMonth = (day: number) => Number(addDays(current.start_date, day).slice(8));

  const ids = await register(
    tx,
    ws,
    dates[0]!.reference_month,
    current.reference_month,
    dayOfMonth,
  );

  const cycles: Cycle[] = [];
  for (const cycle of dates) {
    cycles.push((await createCycle(tx, ws, CreateCycleBody.parse(cycle))).cycle);
  }
  // Com todos ainda planejados: um lançamento pode cair na fatura de outro ciclo.
  for (const [i, entries] of ENTRIES.entries()) {
    for (const entry of entries) await launch(tx, ws, ids, cycles[i]!, entry);
  }
  // Do mais antigo ao atual, para os saldos passarem adiante como no uso real.
  for (const [i, cycle] of cycles.slice(0, CLOSED_CYCLES + 1).entries()) {
    await openCycle(tx, ws, cycle.id, { close_current: true });
    await liveThrough(tx, ws, ids, cycle, today, i === CLOSED_CYCLES);
  }
  await fillPrepaid(tx, ws, today);
}

/** O vale-refeição: saldo de abertura, gastos e a última recarga. */
async function fillPrepaid(tx: Tx, ws: string, today: IsoDate): Promise<void> {
  const daysAgo = (days: number) => addDays(today, -days);
  const toppedUpOn = daysAgo(PREPAID.topupDaysAgo);
  const card = await createCard(
    tx,
    ws,
    CreatePrepaidCardBody.parse({
      name: PREPAID.name,
      color: PREPAID.color,
      balance_cents: PREPAID.opening.cents,
      topup_cents: PREPAID.topup,
      topup_day: Number(toppedUpOn.slice(8)),
    }),
    daysAgo(PREPAID.opening.daysAgo),
  );
  const movements = [
    { kind: 'topup', amount_cents: PREPAID.topup, occurred_on: toppedUpOn },
    ...PREPAID.spends.map((s) => ({
      kind: 'spend',
      description: s.description,
      amount_cents: s.cents,
      occurred_on: daysAgo(s.daysAgo),
    })),
  ];
  for (const m of movements) {
    await createPrepaidMovement(tx, ws, card.id, CreatePrepaidMovementBody.parse(m), today);
  }
}

/** Pessoas, contas, divisão, recorrentes, prestações, reservas e orçamentos. */
async function register(
  tx: Tx,
  ws: string,
  firstMonth: IsoDate,
  currentMonth: IsoDate,
  dayOfMonth: (day: number) => number,
): Promise<Ids> {
  const people = new Map<string, string>();
  for (const name of PEOPLE) people.set(name, (await createPerson(tx, ws, { name })).id);
  const self = (await listPeople(tx, ws, { include_archived: false })).items.find(
    (p) => p.is_self,
  )!;

  const accounts = new Map<string, string>();
  for (const [i, { name, kind, color, ...card }] of ACCOUNTS.entries()) {
    const input = CreateAccountBody.parse({
      name,
      kind,
      color,
      sort_order: i,
      ...('due' in card && { closing_day: dayOfMonth(card.closes), due_day: dayOfMonth(card.due) }),
    });
    accounts.set(name, (await createAccount(tx, ws, input)).id);
  }

  const categories = new Map<string, string>();
  for (const { code, id } of (await listCategories(tx, ws, ListCategoriesQuery.parse({}))).items) {
    if (code) categories.set(code, id);
  }

  const rule = await createSplitRule(tx, ws, {
    name: SPLIT_RULE,
    method: 'percent',
    participants: [
      { person_id: self.id, percent: 50 },
      { person_id: get(people, 'Rafael'), percent: 50 },
    ],
  });

  for (const r of RECURRING) {
    const input = CreateRecurringTemplateBody.parse({
      type: r.type ?? 'expense',
      description: r.description,
      amount_cents: r.cents,
      account_id: get(accounts, r.account),
      category_id: get(categories, r.category),
      split_rule_id: r.split ? rule.id : null,
      day_of_month: dayOfMonth(r.day),
      starts_on_month: firstMonth,
    });
    await createTemplate(tx, ws, input);
  }

  for (const p of INSTALLMENTS) {
    const input = CreateInstallmentPlanBody.parse({
      type: p.type ?? 'expense',
      description: p.description,
      installment_amount_cents: p.cents,
      installments_count: p.count,
      current_installment: p.current,
      current_reference_month: currentMonth,
      account_id: p.account ? get(accounts, p.account) : null,
      category_id: p.category ? get(categories, p.category) : null,
      split_rule_id: p.split ? rule.id : null,
      ...(p.person && { counterparty_person_id: get(people, p.person) }),
      ...(p.day !== undefined && { due_day: dayOfMonth(p.day) }),
    });
    await createPlan(tx, ws, input);
  }

  const goals = new Map<string, string>();
  for (const g of GOALS) {
    const input = CreateGoalBody.parse({
      name: g.name,
      target_cents: g.target,
      initial_balance_cents: g.initial,
      monthly_contribution_cents: g.monthly,
      color: g.color,
    });
    goals.set(g.name, (await createGoal(tx, ws, input)).id);
  }

  for (const b of BUDGETS) {
    await putBudget(tx, ws, get(categories, b.category), { amount_cents: b.cents, cycle_id: null });
  }
  return { accounts, people, categories, goals, ruleId: rule.id };
}

async function launch(
  tx: Tx,
  ws: string,
  ids: Ids,
  cycle: Cycle,
  e: (typeof ENTRIES)[number][number],
): Promise<void> {
  const paidByRafael = e.from === 'Rafael';
  await createTransaction(
    tx,
    ws,
    CreateTransactionBody.parse({
      type: e.type ?? 'expense',
      description: e.description,
      amount_cents: e.cents,
      occurred_on: addDays(cycle.start_date, e.day),
      category_id: get(ids.categories, e.category),
      ...(paidByRafael
        ? { paid_by_person_id: get(ids.people, 'Rafael') }
        : { account_id: get(ids.accounts, e.from) }),
      ...(e.split === true && { split_rule_id: ids.ruleId }),
      ...(typeof e.split === 'number' && {
        shares: [{ person_id: get(ids.people, 'Rafael'), amount_cents: e.split }],
      }),
      ...(e.dueOnDay !== undefined && { due_date: addDays(cycle.start_date, e.dueOnDay) }),
    }),
  );
}

/** O que acontece no ciclo até hoje: contas pagas, aportes e acertos. No fechado, tudo. */
async function liveThrough(
  tx: Tx,
  ws: string,
  ids: Ids,
  cycle: Cycle,
  today: IsoDate,
  isCurrent: boolean,
): Promise<void> {
  const rafael = get(ids.people, 'Rafael');
  const pending = await listTransactions(
    tx,
    ws,
    ListTransactionsQuery.parse({ cycle_id: cycle.id, pending_only: 'true', limit: 500 }),
  );

  if (isCurrent) {
    for (const r of RECURRING.filter((r) => r.currentCents !== undefined)) {
      const generated = pending.items.find((t) => t.description === r.description)!;
      await updateTransaction(
        tx,
        ws,
        generated.id,
        UpdateTransactionBody.parse({ amount_cents: r.currentCents }),
      );
    }
  }
  const cards = new Set(
    ACCOUNTS.filter((a) => a.kind === 'credit_card').map((a) => get(ids.accounts, a.name)),
  );
  for (const t of pending.items) {
    // No cartão, quem se paga é a fatura.
    if (t.account_id && cards.has(t.account_id)) continue;
    if (t.due_date && t.due_date <= today) await settleTransaction(tx, ws, t.id, {});
  }
  for (const s of (await listCycleStatements(tx, ws, cycle.id)).items) {
    if (s.due_date && s.due_date <= today) await settleStatement(tx, ws, s.id, {});
  }

  for (const g of GOALS) {
    if (isCurrent && !g.doneInCurrent) continue;
    const movement = CreateGoalMovementBody.parse({
      fulfill_plan: true,
      cycle_id: cycle.id,
      occurred_on: addDays(cycle.start_date, 1),
    });
    await createMovement(tx, ws, get(ids.goals, g.name), movement);
  }

  const settlement = {
    person_id: rafael,
    cycle_id: cycle.id,
    account_id: get(ids.accounts, 'Conta corrente'),
  };
  if (!isCurrent) {
    await createSettlement(
      tx,
      ws,
      CreateSettlementBody.parse({
        ...settlement,
        settle_balance: true,
        settled_on: addDays(cycle.end_date, -1),
      }),
    );
    return;
  }
  const { paid, paidOnDay, agreed } = RAFAEL_IN_CURRENT;
  await putAgreement(tx, ws, cycle.id, rafael, { amount_cents: agreed });
  await createSettlement(
    tx,
    ws,
    CreateSettlementBody.parse({
      ...settlement,
      amount_cents: paid,
      settled_on: addDays(cycle.start_date, paidOnDay),
    }),
  );
  for (const b of BUDGETS.filter((b) => b.closedInCurrent)) {
    await setBudgetClosed(tx, ws, cycle.id, get(ids.categories, b.category), true);
  }
  await putBankBalance(tx, ws, cycle.id, BANK_BALANCE_CENTS);
}
