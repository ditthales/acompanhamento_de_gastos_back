// Regras de negócio. Recebe o `tx` da transação e chama o repositório.
import type { Tx } from '../../db/tx.js';
import { dayInCycle, statementDates } from '../../lib/dates.js';
import { ApiError, businessRule, notFound } from '../../lib/errors.js';
import { decodeCursor, encodeCursor } from '../../lib/cursor.js';
import { replaceShares } from '../split-rules/shares.js';
import { assertCycleWritable } from '../cycles/guard.js';
import { findCycleWithNeighbors, insertStatement } from '../cycles/repository.js';
import { suggestCycle } from '../cycles/service.js';
import { findInstallmentPlanSummary } from '../installments/repository.js';
import { findTemplate } from '../recurring/repository.js';
import { loadTransactions } from './load.js';
import {
  manualSharePeople,
  ruleSharePeople,
  validateManualShares,
  validatePaidBy,
  rejectIncomeOnCard,
  validateRefs,
} from './refs.js';
import {
  findGeneratedDueDay,
  findSelfId,
  findTransactionForUpdate,
  findTransactionRefs,
  findStatementId,
  findTransactionIncludingDeleted,
  findTransactionRow,
  insertTransaction,
  listShareInputs,
  restoreTransaction as restoreTransactionRow,
  setTransactionSettledAt,
  softDeleteTransaction,
  listTransactionRows,
  transactionTotals,
  type AccountRefRow,
  type TransactionFilters,
  type TransactionForUpdateRow,
  type TransactionRow,
  updateTransaction as updateTransactionRow,
} from './repository.js';
import type {
  CreateTransactionInput,
  SettleTransactionInput,
  ListTransactionsInput,
  TransactionBody,
  TransactionDetailBody,
  TransactionListBody,
  UpdateTransactionInput,
} from './schemas.js';

/** Posição da linha na ordenação `(occurred_on, created_at, id) DESC`. */
const cursorOf = (row: TransactionRow) => ({
  o: row.occurred_on,
  c: row.created_at_text,
  i: row.id,
});

/** Separa o `none` dos ids num filtro de vários valores. */
function idsAndNone(values: string[] | undefined) {
  if (!values) return { ids: undefined, none: false };
  return { ids: values.filter((v) => v !== 'none'), none: values.includes('none') };
}

/**
 * `GET {ws}/transactions` (BE-070): uma página de lançamentos com os filtros, em
 * `(occurred_on, created_at, id) DESC`, e os totais do filtro inteiro (geral e por conta).
 */
export async function listTransactions(
  tx: Tx,
  workspaceId: string,
  query: ListTransactionsInput,
): Promise<TransactionListBody> {
  const cursor = query.cursor === undefined ? undefined : decodeCursor(query.cursor);
  const accounts = idsAndNone(query.account_id);
  const categories = idsAndNone(query.category_id);
  const filters: TransactionFilters = {
    cycleId: query.cycle_id,
    accountIds: accounts.ids,
    accountNone: accounts.none,
    categoryIds: categories.ids,
    categoryNone: categories.none,
    type: query.type,
    personId: query.person_id,
    installments: query.installments,
    generalBudget: query.budget === 'general',
    pendingOnly: query.pending_only,
    q: query.q,
    from: query.from,
    to: query.to,
  };

  const rows = await listTransactionRows(tx, workspaceId, filters, query.limit, cursor);
  const page = rows.slice(0, query.limit);
  const { total, byAccount } = await transactionTotals(tx, workspaceId, filters);
  return {
    items: await loadTransactions(tx, page),
    next_cursor: rows.length > query.limit ? encodeCursor(cursorOf(page[page.length - 1]!)) : null,
    totals: {
      count: total.count,
      expense_cents: total.expense_cents,
      income_cents: total.income_cents,
      my_expense_cents: total.my_expense_cents,
      my_income_cents: total.my_income_cents,
      by_account: byAccount,
    },
  };
}

/** O lançamento no formato da API, com as partes. */
export async function loadTransaction(
  tx: Tx,
  workspaceId: string,
  transactionId: string,
): Promise<TransactionBody | undefined> {
  const row = await findTransactionRow(tx, workspaceId, transactionId);
  return row ? (await loadTransactions(tx, [row]))[0] : undefined;
}

/**
 * `GET {ws}/transactions/{id}` (BE-072): o lançamento (excluído ou de outro workspace → `404`);
 * se for parcela, com o resumo do plano.
 */
export async function getTransaction(
  tx: Tx,
  workspaceId: string,
  transactionId: string,
): Promise<TransactionDetailBody> {
  const transaction = await loadTransaction(tx, workspaceId, transactionId);
  if (!transaction) throw notFound();
  if (!transaction.installment_plan_id) return transaction;
  const plan = await findInstallmentPlanSummary(tx, workspaceId, transaction.installment_plan_id);
  return plan ? { ...transaction, installment_plan: plan } : transaction;
}

/**
 * Ciclo do lançamento: o informado, ou a sugestão de BE-051 pela data e conta. Sem ciclo para a
 * data: `422 BUSINESS_RULE` (`no_cycle_for_date`, com o `reference_month` sugerido).
 */
async function resolveCycle(
  tx: Tx,
  workspaceId: string,
  input: Pick<CreateTransactionInput, 'cycle_id' | 'occurred_on' | 'account_id'>,
): Promise<string> {
  if (input.cycle_id) return input.cycle_id;
  const suggestion = await suggestCycle(
    tx,
    workspaceId,
    input.occurred_on,
    input.account_id ?? undefined,
  );
  if (!suggestion.cycle) {
    throw businessRule('no_cycle_for_date', {
      field: 'occurred_on',
      reference_month: suggestion.reference_month,
    });
  }
  return suggestion.cycle.id;
}

/** Quem pagou, com "eu" normalizado para `null` (BE-111). */
async function normalizePayer(
  tx: Tx,
  workspaceId: string,
  personId: string | null | undefined,
): Promise<string | null> {
  if (!personId) return null;
  return personId === (await findSelfId(tx, workspaceId)) ? null : personId;
}

/**
 * `POST {ws}/transactions` (BE-071): lança uma despesa, receita ou estorno, numa transação:
 *
 * 1. ciclo (informado ou sugerido) e a guarda de ciclo fechado (`409 CYCLE_CLOSED`);
 * 2. referências (`validateRefs`) e receita fora de cartão (`rejectIncomeOnCard`, BE-159);
 * 3. divisão: `split_rule_id` e `shares` juntos → `split_and_shares`; receita dividida →
 *    `income_cannot_be_split`; partes manuais (`validateManualShares`);
 * 4. pagamento: no cartão, `settled_at` sempre nulo (`settled: true` →
 *    `settle_statement_instead`); fora dele, `settled` informado é respeitado, e sem ele nasce
 *    pago se não tem `due_date`; pago por outra pessoa (BE-111, `validatePaidBy`), sempre pago;
 * 5. grava o lançamento e as partes (`replaceShares`, BE-045);
 * 6. cartão sem fatura no ciclo (arquivado e desarquivado, por exemplo) ganha a fatura, para o
 *    lançamento aparecer no checklist.
 */
export async function createTransaction(
  tx: Tx,
  workspaceId: string,
  input: CreateTransactionInput,
): Promise<TransactionBody> {
  const cycleId = await resolveCycle(tx, workspaceId, input);
  await assertCycleWritable(tx, workspaceId, cycleId);

  const payerId = await normalizePayer(tx, workspaceId, input.paid_by_person_id);
  const account = await validateRefs(tx, workspaceId, {
    type: input.type,
    account_id: input.account_id ?? null,
    category_id: input.category_id ?? null,
    counterparty_person_id: input.counterparty_person_id ?? null,
    paid_by_person_id: payerId,
    split_rule_id: input.split_rule_id ?? null,
  });
  rejectIncomeOnCard(input.type, account);

  if (input.split_rule_id && input.shares) {
    throw businessRule('split_and_shares', { field: 'shares' });
  }
  if (input.type === 'income' && (input.split_rule_id || input.shares?.length)) {
    throw businessRule('income_cannot_be_split', {
      field: input.split_rule_id ? 'split_rule_id' : 'shares',
    });
  }
  if (input.shares?.length) {
    await validateManualShares(tx, workspaceId, input.amount_cents, input.shares);
  }
  if (payerId) {
    validatePaidBy({
      payerId,
      type: input.type,
      account_id: input.account_id ?? null,
      settled: input.settled,
      sharePeople: input.split_rule_id
        ? await ruleSharePeople(tx, workspaceId, input.split_rule_id)
        : manualSharePeople(input.shares ?? []),
    });
  }

  let settledAt: Date | null;
  if (payerId) {
    settledAt = new Date();
  } else if (account?.kind === 'credit_card') {
    if (input.settled === true)
      throw businessRule('settle_statement_instead', { field: 'settled' });
    settledAt = null;
  } else if (input.settled !== undefined) {
    settledAt = input.settled ? new Date() : null;
  } else {
    settledAt = input.due_date ? null : new Date();
  }

  const id = await insertTransaction(tx, workspaceId, {
    id: input.id,
    cycle_id: cycleId,
    type: input.type,
    account_id: input.account_id ?? null,
    category_id: input.category_id ?? null,
    description: input.description,
    amount_cents: input.amount_cents,
    occurred_on: input.occurred_on,
    due_date: input.due_date ?? null,
    settled_at: settledAt,
    counterparty_person_id: input.counterparty_person_id ?? null,
    paid_by_person_id: payerId,
    split_rule_id: input.split_rule_id ?? null,
    notes: input.notes ?? null,
  });
  await replaceShares(
    tx,
    workspaceId,
    id,
    input.amount_cents,
    input.split_rule_id ?? null,
    input.shares?.map((s) => ({ personId: s.person_id, amountCents: s.amount_cents })),
  );

  if (account?.kind === 'credit_card') await ensureStatement(tx, workspaceId, account, cycleId);

  return (await loadTransaction(tx, workspaceId, id))!;
}

/** Cartão sem fatura no ciclo ganha a fatura, para o lançamento aparecer no checklist. */
async function ensureStatement(
  tx: Tx,
  workspaceId: string,
  account: AccountRefRow,
  cycleId: string,
): Promise<void> {
  const cycle = (await findCycleWithNeighbors(tx, workspaceId, cycleId))!;
  await insertStatement(tx, workspaceId, {
    accountId: account.id,
    cycleId,
    ...statementDates(cycle, account),
  });
}

/** Campos que uma parcela aceita no `PATCH`; o resto é do parcelamento (BE-083). */
const INSTALLMENT_EDITABLE = new Set(['notes', 'occurred_on']);
/** E, fora do cartão, o vencimento só daquele ciclo (BE-158). No cartão, quem vence é a fatura. */
const INSTALLMENT_DUE = new Set(['due_date', 'custom_dates']);

/**
 * Datas de um lançamento gerado pelo ciclo (recorrente ou parcela) depois do `PATCH` (BE-158).
 *
 * - `due_date` diferente do atual: a data passa a ser do usuário (`custom_dates`).
 * - `custom_dates: false`: volta ao dia do cadastro, dentro do ciclo.
 * - No cartão não há vencimento próprio para guardar.
 * - A data do recorrente nasce igual ao vencimento e o acompanha, a não ser que venha no corpo.
 *
 * Lançamento que o usuário criou: `custom_dates` não se aplica, e as datas são as do corpo.
 */
async function generatedDates(
  tx: Tx,
  workspaceId: string,
  cur: TransactionForUpdateRow,
  input: UpdateTransactionInput,
  next: {
    cycle_id: string;
    account_id: string | null;
    due_date: string | null;
    occurred_on: string;
  },
  account: AccountRefRow | undefined,
): Promise<{ due_date: string | null; occurred_on: string; custom_dates: boolean }> {
  let { due_date: due, occurred_on: occurred } = next;
  if (!cur.installment_plan_id && !cur.recurring_template_id) {
    return { due_date: due, occurred_on: occurred, custom_dates: false };
  }
  let custom = cur.custom_dates || due !== cur.due_date;
  if (input.custom_dates === false) {
    const cycle = await findGeneratedDueDay(tx, workspaceId, cur.id, {
      cycleId: next.cycle_id,
      accountId: next.account_id,
    });
    due = cycle.day == null ? null : dayInCycle(cycle, cycle.day);
    custom = false;
  }
  if (account?.kind === 'credit_card') custom = false;
  if (
    cur.recurring_template_id &&
    input.occurred_on === undefined &&
    due !== null &&
    cur.occurred_on === cur.due_date
  ) {
    occurred = due;
  }
  return { due_date: due, occurred_on: occurred, custom_dates: custom };
}

/**
 * `custom_amount: false` (BE-173): o corpo passa a pedir o valor e a divisão atuais do recorrente.
 * Em lançamento de outra origem não há ajuste para desfazer.
 */
async function withTemplateAmount(
  tx: Tx,
  workspaceId: string,
  cur: TransactionForUpdateRow,
  input: UpdateTransactionInput,
): Promise<UpdateTransactionInput> {
  if (input.custom_amount !== false || !cur.recurring_template_id) return input;
  const template = (await findTemplate(tx, workspaceId, cur.recurring_template_id))!;
  return {
    ...input,
    amount_cents: template.amount_cents,
    split_rule_id: template.split_rule_id,
    shares: template.shares.map(({ person_id, amount_cents }) => ({ person_id, amount_cents })),
  };
}

/** As partes do corpo são as que o lançamento já tem? */
const sameShares = (
  a: readonly { person_id: string; amount_cents: number }[],
  b: readonly { person_id: string; amount_cents: number }[],
) =>
  a.length === b.length &&
  a.every((s) => b.some((x) => x.person_id === s.person_id && x.amount_cents === s.amount_cents));

/**
 * O valor ou a divisão de um lançamento de recorrente é do usuário depois do `PATCH` (BE-173)?
 * Reenviar o mesmo valor ou as mesmas partes não conta como ajuste.
 */
async function customAmount(
  tx: Tx,
  cur: TransactionForUpdateRow,
  input: UpdateTransactionInput,
  next: { amount_cents: number; split_rule_id: string | null },
): Promise<boolean> {
  if (!cur.recurring_template_id || input.custom_amount === false) return false;
  if (
    cur.custom_amount ||
    next.amount_cents !== cur.amount_cents ||
    next.split_rule_id !== cur.split_rule_id
  ) {
    return true;
  }
  return (
    input.shares !== undefined &&
    next.split_rule_id === null &&
    !sameShares(input.shares, await listShareInputs(tx, cur.id))
  );
}

/**
 * `PATCH {ws}/transactions/{id}` (BE-073): corrige um lançamento, inclusive o ciclo.
 *
 * 1. Parcela: só `notes`, `occurred_on` e, fora do cartão, `due_date` e `custom_dates`
 *    (`422 managed_by_installment_plan`, com `fields`).
 * 2. O ciclo atual e o de destino aceitam escrita (`409 CYCLE_CLOSED`).
 * 3. Estado final = atual + corpo; receita com valor negativo dá `400`.
 * 4. Referências do estado final (`archived_reference` só nos campos alterados). Virar receita em
 *    cartão dá `422 income_on_credit_card` (BE-159).
 * 5. Divisão: as regras de BE-071 no estado final. `shares` sem `split_rule_id` substitui a regra;
 *    tirar a regra sem mandar `shares` deixa 100% meu. Partes manuais que ficam inválidas com o
 *    novo valor dão `422 shares_exceed_amount` (o cliente reenvia `shares`).
 * 6. Pagamento: no cartão, `settled_at` nulo; `settled` informado vale fora dele; sem ele, mantém
 *    (saindo do cartão, vale a regra de BE-071: sem `due_date`, pago). Pago por outra pessoa
 *    (BE-111): sempre pago; ao voltar para "eu", com `due_date` fica pendente.
 * 7. Vencimento de um lançamento gerado (BE-158, `generatedDates`): ajustado, deixa de seguir os
 *    recálculos; `custom_dates: false` volta ao dia do cadastro.
 * 8. Valor e divisão de um lançamento de recorrente (BE-173, `customAmount`): ajustados, a edição do
 *    recorrente os mantém; `custom_amount: false` volta aos do cadastro.
 * 9. Grava, refaz as partes quando valor, tipo, regra ou partes mudaram, e garante a fatura.
 */
export async function updateTransaction(
  tx: Tx,
  workspaceId: string,
  transactionId: string,
  body: UpdateTransactionInput,
): Promise<TransactionBody> {
  const cur = await findTransactionForUpdate(tx, workspaceId, transactionId);
  if (!cur) throw notFound();
  // Só o que veio no corpo: a regra do cadastro pode estar arquivada, e voltar a ela é permitido.
  const changed = new Set(Object.keys(body));
  const input = await withTemplateAmount(tx, workspaceId, cur, body);
  const restoresAmount = input !== body;

  if (cur.installment_plan_id) {
    const { account } = await findTransactionRefs(tx, workspaceId, {
      accountId: cur.account_id,
      categoryId: null,
      personId: null,
      ruleId: null,
    });
    const card = account?.kind === 'credit_card';
    const fields = [...changed].filter(
      (k) => !INSTALLMENT_EDITABLE.has(k) && (card || !INSTALLMENT_DUE.has(k)),
    );
    if (fields.length > 0) throw businessRule('managed_by_installment_plan', { fields });
  }

  await assertCycleWritable(tx, workspaceId, cur.cycle_id);
  const cycleId = input.cycle_id ?? cur.cycle_id;
  if (cycleId !== cur.cycle_id) await assertCycleWritable(tx, workspaceId, cycleId);

  const pick = <K extends keyof UpdateTransactionInput & keyof TransactionForUpdateRow>(k: K) =>
    (input[k] === undefined ? cur[k] : input[k]) as NonNullable<UpdateTransactionInput[K]> | null;
  const next = {
    type: input.type ?? cur.type,
    account_id: pick('account_id'),
    category_id: pick('category_id'),
    description: input.description ?? cur.description,
    amount_cents: input.amount_cents ?? cur.amount_cents,
    occurred_on: input.occurred_on ?? cur.occurred_on,
    due_date: pick('due_date'),
    counterparty_person_id: pick('counterparty_person_id'),
    paid_by_person_id:
      input.paid_by_person_id === undefined
        ? cur.paid_by_person_id
        : await normalizePayer(tx, workspaceId, input.paid_by_person_id),
    split_rule_id: pick('split_rule_id'),
    notes: pick('notes'),
  };
  if (next.type === 'income' && next.amount_cents < 0) {
    throw new ApiError(400, 'VALIDATION_ERROR', undefined, [
      { field: 'amount_cents', issue: 'must be positive for income' },
    ]);
  }
  // Partes manuais novas substituem a regra.
  if (input.shares !== undefined && input.split_rule_id === undefined) next.split_rule_id = null;

  const account = await validateRefs(
    tx,
    workspaceId,
    {
      type: next.type,
      account_id: next.account_id,
      category_id: next.category_id,
      counterparty_person_id: next.counterparty_person_id,
      paid_by_person_id: next.paid_by_person_id,
      split_rule_id: next.split_rule_id,
    },
    changed,
  );
  // Só se a mudança é essa: receita antiga em cartão, de ciclo reaberto, continua editável na nota.
  if (next.type !== cur.type || next.account_id !== cur.account_id) {
    rejectIncomeOnCard(next.type, account);
  }

  if (input.split_rule_id && input.shares?.length) {
    throw businessRule('split_and_shares', { field: 'shares' });
  }
  const ruleRemoved = cur.split_rule_id !== null && next.split_rule_id === null;
  const keptManual =
    input.shares === undefined && next.split_rule_id === null && !ruleRemoved
      ? await listShareInputs(tx, transactionId)
      : [];
  if (next.type === 'income' && (next.split_rule_id || input.shares?.length || keptManual.length)) {
    throw businessRule('income_cannot_be_split', {
      field: next.split_rule_id ? 'split_rule_id' : 'shares',
    });
  }
  if (restoresAmount) {
    // Já conferidas ao gravar o recorrente; uma pessoa arquivada depois não impede a volta.
  } else if (input.shares?.length) {
    await validateManualShares(tx, workspaceId, next.amount_cents, input.shares);
  } else if (keptManual.length > 0) {
    await validateManualShares(tx, workspaceId, next.amount_cents, keptManual);
  }

  const recomputesRule =
    next.split_rule_id !== null &&
    (restoresAmount ||
      changed.has('amount_cents') ||
      changed.has('split_rule_id') ||
      changed.has('type'));
  if (next.paid_by_person_id) {
    // As partes que o lançamento vai ter: as da regra, as novas ou as que já estão gravadas.
    let sharePeople: { field: string; person_id: string }[];
    if (recomputesRule) {
      sharePeople = await ruleSharePeople(tx, workspaceId, next.split_rule_id!);
    } else if (next.split_rule_id) {
      sharePeople = (await listShareInputs(tx, transactionId)).map((s) => ({
        field: 'split_rule_id',
        person_id: s.person_id,
      }));
    } else {
      sharePeople = manualSharePeople(input.shares ?? keptManual);
    }
    validatePaidBy({
      payerId: next.paid_by_person_id,
      type: next.type,
      account_id: next.account_id,
      recurring_template_id: cur.recurring_template_id,
      settled: input.settled,
      sharePeople,
    });
  }

  const curAccount = cur.account_id
    ? await findTransactionRefs(tx, workspaceId, {
        accountId: cur.account_id,
        categoryId: null,
        personId: null,
        ruleId: null,
      })
    : undefined;
  const wasCard = curAccount?.account?.kind === 'credit_card';
  let settledAt: Date | null;
  if (next.paid_by_person_id) {
    settledAt = cur.settled_at ?? new Date();
  } else if (account?.kind === 'credit_card') {
    if (input.settled === true)
      throw businessRule('settle_statement_instead', { field: 'settled' });
    settledAt = null;
  } else if (input.settled !== undefined) {
    // Já acertado na conta da pessoa (BE-168): marcar de novo contaria o dinheiro duas vezes.
    settledAt =
      input.settled && !(await settledByPerson(tx, workspaceId, cur))
        ? (cur.settled_at ?? new Date())
        : null;
  } else if (wasCard || cur.paid_by_person_id) {
    // O pagamento de antes não dependia de mim: vale a regra de quem nasce agora.
    settledAt = next.due_date ? null : (cur.settled_at ?? new Date());
  } else {
    settledAt = cur.settled_at;
  }

  await updateTransactionRow(tx, workspaceId, transactionId, {
    ...next,
    ...(await generatedDates(tx, workspaceId, cur, input, { ...next, cycle_id: cycleId }, account)),
    custom_amount: await customAmount(tx, cur, input, next),
    cycle_id: cycleId,
    settled_at: settledAt,
  });

  if (recomputesRule) {
    await replaceShares(tx, workspaceId, transactionId, next.amount_cents, next.split_rule_id);
  } else if (!next.split_rule_id && (input.shares !== undefined || ruleRemoved)) {
    await replaceShares(
      tx,
      workspaceId,
      transactionId,
      next.amount_cents,
      null,
      (input.shares ?? []).map((s) => ({ personId: s.person_id, amountCents: s.amount_cents })),
    );
  }

  if (account?.kind === 'credit_card') await ensureStatement(tx, workspaceId, account, cycleId);

  return (await loadTransaction(tx, workspaceId, transactionId))!;
}

/**
 * `DELETE {ws}/transactions/{id}` (BE-074): exclusão suave. Já excluído ou inexistente → `404`;
 * parcela → `422 managed_by_installment_plan` (cancela-se o plano, BE-084); ciclo fechado →
 * `409 CYCLE_CLOSED`. Desfazer é BE-077 (restaura o mesmo registro).
 */
export async function deleteTransaction(
  tx: Tx,
  workspaceId: string,
  transactionId: string,
): Promise<void> {
  const cur = await findTransactionForUpdate(tx, workspaceId, transactionId);
  if (!cur) throw notFound();
  if (cur.installment_plan_id) throw businessRule('managed_by_installment_plan');
  await assertCycleWritable(tx, workspaceId, cur.cycle_id);
  await softDeleteTransaction(tx, workspaceId, transactionId);
}

/**
 * `POST {ws}/transactions/{id}/settle` (BE-075): o `pg` de uma conta avulsa ou receita. No cartão,
 * quem é paga é a fatura: `422 settle_statement_instead` com o `statement_id` (ou `null`). Já
 * pago, ou já acertado na conta da pessoa (BE-168): `200` sem mudança. Ciclo fechado:
 * `409 CYCLE_CLOSED`.
 */
export async function settleTransaction(
  tx: Tx,
  workspaceId: string,
  transactionId: string,
  input: SettleTransactionInput,
): Promise<TransactionBody> {
  const cur = await findTransactionForUpdate(tx, workspaceId, transactionId);
  if (!cur) throw notFound();
  await rejectCreditCard(tx, workspaceId, cur);
  await assertCycleWritable(tx, workspaceId, cur.cycle_id);
  if (!cur.settled_at && !(await settledByPerson(tx, workspaceId, cur))) {
    await setTransactionSettledAt(tx, workspaceId, transactionId, input?.settled_at ?? new Date());
  }
  return (await loadTransaction(tx, workspaceId, transactionId))!;
}

/**
 * `DELETE {ws}/transactions/{id}/settle` (BE-076): desfaz o `pg`. Cartão: `422
 * settle_statement_instead` (quem é paga é a fatura). Já pendente: `200` sem mudança. Ciclo
 * fechado: `409 CYCLE_CLOSED`. Pago por outra pessoa: `422 paid_by_always_settled` (BE-111).
 * Acertado na conta da pessoa: `422 settled_with_person` (BE-168), porque o que se desfaz é o acerto.
 */
export async function unsettleTransaction(
  tx: Tx,
  workspaceId: string,
  transactionId: string,
): Promise<TransactionBody> {
  const cur = await findTransactionForUpdate(tx, workspaceId, transactionId);
  if (!cur) throw notFound();
  await rejectCreditCard(tx, workspaceId, cur);
  await assertCycleWritable(tx, workspaceId, cur.cycle_id);
  if (cur.paid_by_person_id) throw businessRule('paid_by_always_settled');
  if (await settledByPerson(tx, workspaceId, cur)) throw businessRule('settled_with_person');
  if (cur.settled_at) await setTransactionSettledAt(tx, workspaceId, transactionId, null);
  return (await loadTransaction(tx, workspaceId, transactionId))!;
}

/** Sem `pg` próprio, mas quitado porque a conta da pessoa no ciclo está zerada (BE-168). */
async function settledByPerson(
  tx: Tx,
  workspaceId: string,
  t: Pick<TransactionForUpdateRow, 'id' | 'settled_at' | 'counterparty_person_id'>,
): Promise<boolean> {
  if (t.settled_at || !t.counterparty_person_id) return false;
  return (await loadTransaction(tx, workspaceId, t.id))!.is_settled;
}

/** Lançamento no cartão não se paga sozinho: `422 settle_statement_instead`, com a fatura. */
async function rejectCreditCard(
  tx: Tx,
  workspaceId: string,
  t: Pick<TransactionForUpdateRow, 'account_id' | 'cycle_id'>,
): Promise<void> {
  if (!t.account_id) return;
  const { account } = await findTransactionRefs(tx, workspaceId, {
    accountId: t.account_id,
    categoryId: null,
    personId: null,
    ruleId: null,
  });
  if (account?.kind !== 'credit_card') return;
  throw businessRule('settle_statement_instead', {
    statement_id: await findStatementId(tx, workspaceId, account.id, t.cycle_id),
  });
}

/**
 * `POST {ws}/transactions/{id}/restore` (BE-077): o "Desfazer" da exclusão. Volta a mesma linha,
 * com as partes, a regra, o recorrente e o pagamento. Não excluído: `200` sem mudança. Excluído
 * há mais de 24 horas: `422 restore_expired`. Parcela (excluída pelo plano):
 * `422 managed_by_installment_plan`. Ciclo fechado: `409 CYCLE_CLOSED`.
 */
export async function restoreTransaction(
  tx: Tx,
  workspaceId: string,
  transactionId: string,
): Promise<TransactionBody> {
  const cur = await findTransactionIncludingDeleted(tx, workspaceId, transactionId);
  if (!cur) throw notFound();
  if (cur.deleted) {
    if (cur.installment_plan_id) throw businessRule('managed_by_installment_plan');
    if (cur.expired) throw businessRule('restore_expired');
    await assertCycleWritable(tx, workspaceId, cur.cycle_id);
    await restoreTransactionRow(tx, workspaceId, transactionId);
  }
  return (await loadTransaction(tx, workspaceId, transactionId))!;
}
