// Regras de negócio. Recebe o `tx` da transação e chama o repositório.
import type { Tx } from '../../db/tx.js';
import { addMonths, monthsBetween, type IsoDate } from '../../lib/dates.js';
import { businessRule, notFound } from '../../lib/errors.js';
import { currentReferenceMonth } from '../cycles/repository.js';
import { resolveManualSplit, saveManualShares } from '../split-rules/manual-shares.js';
import { validateRefs } from '../transactions/refs.js';
import { findSelfId } from '../transactions/repository.js';
import {
  cancelPlan as cancelPlanRow,
  findPlan,
  insertPlan,
  listClosedInstallmentNumbers,
  listCycleMonths,
  listCyclesToSync,
  listPlanInstallments,
  listPlans as listPlanRows,
  lockPlanCycles,
  outstandingByAccount,
  projection as projectionRows,
  softDeleteInstallmentsFrom,
  softDeletePlan,
  updatePlan as updatePlanRow,
  type PlanRow,
  type PlanType,
} from './repository.js';
import { amountOf, resolveAmounts, sumOf, type ResolvedAmounts } from './amounts.js';
import type {
  ByAccountBody,
  ByAccountInput,
  CancelInstallmentPlanInput,
  CancelInstallmentPlanResultBody,
  CreateInstallmentPlanInput,
  CreateInstallmentPlanResultBody,
  GetInstallmentPlanInput,
  InstallmentPlanDetailBody,
  InstallmentPlanBody,
  InstallmentPlanListBody,
  ListInstallmentPlansInput,
  ProjectionBody,
  ProjectionInput,
  UpdateInstallmentPlanInput,
  UpdateInstallmentPlanResultBody,
} from './schemas.js';
import { planStatus } from './status.js';
import { syncInstallments } from './sync.js';

/** Linha do banco → objeto Plano, com a situação no mês de referência. */
export function toPlanBody(row: PlanRow, referenceMonth: IsoDate): InstallmentPlanBody {
  return {
    id: row.id,
    type: row.type,
    description: row.description,
    account_id: row.account_id,
    account_name: row.account_name,
    counterparty_person_id: row.counterparty_person_id,
    counterparty_person_name: row.counterparty_person_name,
    due_day: row.due_day,
    category_id: row.category_id,
    split_rule_id: row.split_rule_id,
    shares: row.shares,
    installment_amount_cents: row.installment_amount_cents,
    first_installment_amount_cents: row.first_installment_amount_cents,
    installments_count: row.installments_count,
    first_reference_month: row.first_reference_month,
    last_reference_month: addMonths(row.first_reference_month, row.installments_count - 1),
    total_amount_cents: row.total_amount_cents,
    purchase_date: row.purchase_date,
    cancelled_at: row.cancelled_at ? row.cancelled_at.toISOString() : null,
    status: planStatus(row, referenceMonth, Number(row.my_ratio)),
  };
}

/** Mês da parcela 1: o informado, ou o da compra antiga ("estou na 6ª em dez/26"). */
function resolveFirstMonth(input: CreateInstallmentPlanInput): IsoDate {
  if (
    input.current_installment !== undefined &&
    input.current_installment > input.installments_count
  ) {
    throw businessRule('current_out_of_range', { field: 'current_installment' });
  }
  if (input.first_reference_month) return input.first_reference_month;
  if (input.current_installment === undefined || !input.current_reference_month) {
    throw businessRule('start_required', { field: 'first_reference_month' });
  }
  return addMonths(input.current_reference_month, -(input.current_installment - 1));
}

/**
 * O que cada tipo de plano aceita, sobre o estado final. O que eu pago tem uma conta, uma pessoa para
 * quem vai o dinheiro (BE-177) ou as duas, e pode ser dividido; o que uma pessoa me paga (BE-175) tem só
 * a pessoa. O dia combinado depende de haver uma pessoa.
 */
async function validateTypeFields(
  tx: Tx,
  workspaceId: string,
  type: PlanType,
  f: {
    account_id?: string | null | undefined;
    counterparty_person_id?: string | null | undefined;
    due_day?: number | null | undefined;
    split_rule_id?: string | null | undefined;
    shares?: readonly unknown[] | undefined;
  },
): Promise<void> {
  if (type === 'income' && f.account_id) {
    throw businessRule('account_not_allowed', { field: 'account_id' });
  }
  if (!f.counterparty_person_id) {
    if (type === 'income') {
      throw businessRule('person_required', { field: 'counterparty_person_id' });
    }
    if (!f.account_id) throw businessRule('account_required', { field: 'account_id' });
    if (f.due_day != null) throw businessRule('due_day_not_allowed', { field: 'due_day' });
    return;
  }
  if (f.counterparty_person_id === (await findSelfId(tx, workspaceId))) {
    throw businessRule('self_person', { field: 'counterparty_person_id' });
  }
  if (type === 'income' && (f.split_rule_id || f.shares?.length)) {
    throw businessRule('income_cannot_be_split', {
      field: f.split_rule_id ? 'split_rule_id' : 'shares',
    });
  }
}

/** No cartão, quem se paga é a fatura: a parcela não entraria na conta da pessoa (BE-177). */
function rejectPersonOnCard(personId: string | null, account: { kind: string } | undefined): void {
  if (personId && account?.kind === 'credit_card') {
    throw businessRule('person_on_credit_card', { field: 'counterparty_person_id' });
  }
}

/**
 * Registra o parcelamento (BE-081) e gera as parcelas nos ciclos que já existem e aceitam escrita
 * (BE-087). As demais nascem quando cada ciclo for criado (BE-052).
 */
export async function createPlan(
  tx: Tx,
  workspaceId: string,
  input: CreateInstallmentPlanInput,
): Promise<CreateInstallmentPlanResultBody> {
  const amounts = resolveAmounts({
    count: input.installments_count,
    total: input.total_amount_cents,
    installment: input.installment_amount_cents,
    first: input.first_installment_amount_cents,
  });
  const firstMonth = resolveFirstMonth(input);
  await validateTypeFields(tx, workspaceId, input.type, input);

  const split = await resolveManualSplit(tx, workspaceId, amounts.installment_amount_cents, input);

  // A conta arquivada tem um `issue` próprio; as demais referências seguem BE-071.
  const refs = {
    type: input.type,
    account_id: input.account_id ?? null,
    category_id: input.category_id ?? null,
    counterparty_person_id: input.counterparty_person_id ?? null,
    split_rule_id: split.split_rule_id,
  };
  const account = await validateRefs(
    tx,
    workspaceId,
    refs,
    new Set(['category_id', 'counterparty_person_id', 'split_rule_id']),
  );
  if (account?.archived) throw businessRule('account_archived', { field: 'account_id' });
  rejectPersonOnCard(refs.counterparty_person_id, account);

  const id = await insertPlan(tx, workspaceId, {
    id: input.id,
    type: input.type,
    description: input.description,
    account_id: refs.account_id,
    counterparty_person_id: refs.counterparty_person_id,
    due_day: input.due_day ?? null,
    category_id: refs.category_id,
    split_rule_id: refs.split_rule_id,
    ...amounts,
    installments_count: input.installments_count,
    first_reference_month: firstMonth,
    purchase_date: input.purchase_date ?? null,
  });
  await saveManualShares(tx, 'installment_plan_shares', workspaceId, id, split.shares);
  const { created } = await syncInstallments(tx, { wsId: workspaceId, planId: id });

  const row = (await findPlan(tx, workspaceId, id))!;
  const month = await currentReferenceMonth(tx, workspaceId);
  return { plan: toPlanBody(row, month), generated_transactions: created };
}

/**
 * A tabela de Prestações do mês (BE-080): cada plano do tipo pedido (o que eu pago, por padrão, ou o
 * que me pagam) com a situação no mês, filtrado por `state`.
 * `totals` soma só os planos ativos no mês, qualquer que seja o filtro, para bater com o "pra
 * quitar" de BE-086.
 */
export async function listPlans(
  tx: Tx,
  workspaceId: string,
  query: ListInstallmentPlansInput,
): Promise<InstallmentPlanListBody> {
  const month = query.month ?? (await currentReferenceMonth(tx, workspaceId));
  const plans = (await listPlanRows(tx, workspaceId, query.type, query.account_id)).map((row) =>
    toPlanBody(row, month),
  );

  const totals: InstallmentPlanListBody['totals'] = {
    monthly_cents: 0,
    my_monthly_cents: 0,
    outstanding_cents: 0,
    my_outstanding_cents: 0,
    by_responsibility: {
      mine: { monthly_cents: 0, outstanding_cents: 0 },
      shared: { monthly_cents: 0, my_monthly_cents: 0, outstanding_cents: 0 },
      others: { monthly_cents: 0, outstanding_cents: 0 },
    },
  };
  for (const plan of plans) {
    const { status } = plan;
    if (status.state !== 'active') continue;
    const amount = amountOf(plan, status.current_number);
    totals.monthly_cents += amount;
    totals.my_monthly_cents += status.my_installment_cents;
    totals.outstanding_cents += status.outstanding_cents;
    totals.my_outstanding_cents += status.my_outstanding_cents;
    const group = totals.by_responsibility[status.responsibility];
    group.monthly_cents += amount;
    group.outstanding_cents += status.outstanding_cents;
    if (status.responsibility === 'shared') {
      totals.by_responsibility.shared.my_monthly_cents += status.my_installment_cents;
    }
  }

  return {
    reference_month: month,
    items: query.state === 'all' ? plans : plans.filter((p) => p.status.state === query.state),
    totals,
  };
}

/**
 * Detalhe do plano (BE-082): o Plano e cada parcela, da 1ª à última, com o lançamento quando
 * gerado. Sem lançamento, a parcela é `not_generated` se não vai mais nascer (mês antes do
 * primeiro ciclo do workspace, ciclo do mês que existe mas não recebeu, ou plano cancelado) e
 * `future` se o ciclo do mês ainda não existe.
 */
export async function getPlan(
  tx: Tx,
  workspaceId: string,
  planId: string,
  query: GetInstallmentPlanInput,
): Promise<InstallmentPlanDetailBody> {
  const row = await findPlan(tx, workspaceId, planId);
  if (!row) throw notFound();
  const month = query.month ?? (await currentReferenceMonth(tx, workspaceId));

  const generated = new Map(
    (await listPlanInstallments(tx, workspaceId, planId)).map((t) => [t.installment_number, t]),
  );
  const cycleMonths = new Set(
    (await listCycleMonths(tx, workspaceId)).map((c) => c.reference_month),
  );
  const firstCycleMonth = [...cycleMonths][0];

  const installments: InstallmentPlanDetailBody['installments'] = [];
  for (let n = 1; n <= row.installments_count; n++) {
    const referenceMonth = addMonths(row.first_reference_month, n - 1);
    const t = generated.get(n);
    if (t) {
      installments.push({
        number: n,
        reference_month: referenceMonth,
        transaction_id: t.id,
        cycle_id: t.cycle_id,
        state: 'generated',
        is_settled: t.is_settled,
      });
      continue;
    }
    const gone =
      row.cancelled_at != null ||
      cycleMonths.has(referenceMonth) ||
      (firstCycleMonth !== undefined && referenceMonth < firstCycleMonth);
    installments.push({
      number: n,
      reference_month: referenceMonth,
      transaction_id: null,
      cycle_id: null,
      state: gone ? 'not_generated' : 'future',
    });
  }

  return { ...toPlanBody(row, month), installments };
}

/**
 * Valores do plano depois do `PATCH` (BE-130), com as mesmas regras do `POST`. Vazio se nada muda.
 *
 * - Total enviado: divide de novo, com a parcela e a primeira que vieram junto.
 * - Só a primeira: as outras dividem o resto do total; sem total, a parcela fica.
 * - Parcela sem total: vale a parcela, e o total guardado passa a ser a soma.
 * - Só a quantidade: as parcelas mantêm o valor, e o total guardado passa a ser a soma.
 */
function resolvePatchAmounts(
  current: PlanRow,
  input: UpdateInstallmentPlanInput,
  count: number,
): Partial<ResolvedAmounts> {
  const installment = input.installment_amount_cents;
  const first = input.first_installment_amount_cents;
  if (input.total_amount_cents != null) {
    return resolveAmounts({ count, total: input.total_amount_cents, installment, first });
  }

  const clearTotal = input.total_amount_cents === null;
  const total = clearTotal ? null : current.total_amount_cents;
  if (first !== undefined && installment === undefined && total !== null) {
    return resolveAmounts({ count, total, first });
  }

  let amounts;
  if (installment !== undefined || first !== undefined) {
    amounts = resolveAmounts({
      count,
      installment: installment ?? current.installment_amount_cents,
      first,
    });
  } else if (input.installments_count !== undefined && count !== current.installments_count) {
    amounts = current;
  } else {
    return clearTotal ? { total_amount_cents: null } : {};
  }
  return {
    installment_amount_cents: amounts.installment_amount_cents,
    first_installment_amount_cents: amounts.first_installment_amount_cents,
    total_amount_cents:
      clearTotal || (total === null && first === undefined) ? null : sumOf(amounts, count),
  };
}

/** Partes manuais como texto, sem depender da ordem, para saber se mudaram. */
const sharesKey = (shares: readonly { person_id: string; amount_cents: number }[]) =>
  shares
    .map((s) => `${s.person_id}:${s.amount_cents}`)
    .sort()
    .join();

/**
 * Corrige o plano (BE-083) e sincroniza as parcelas dos ciclos abertos e planejados (BE-087, modo
 * `sync`): as que continuam no intervalo mudam, as que saíram são excluídas (suave) e as que
 * entraram são criadas. Ciclo fechado fica como está. Plano cancelado não se edita.
 */
export async function updatePlan(
  tx: Tx,
  workspaceId: string,
  planId: string,
  input: UpdateInstallmentPlanInput,
): Promise<UpdateInstallmentPlanResultBody> {
  const current = await findPlan(tx, workspaceId, planId, { forUpdate: true });
  if (!current) throw notFound();
  if (current.cancelled_at) throw businessRule('plan_cancelled');
  const accountId = input.account_id === undefined ? current.account_id : input.account_id;
  const personId =
    input.counterparty_person_id === undefined
      ? current.counterparty_person_id
      : input.counterparty_person_id;
  // O dia combinado é com a pessoa: sem ela, sai junto.
  const dueDay = input.due_day === undefined ? (personId ? current.due_day : null) : input.due_day;
  await validateTypeFields(tx, workspaceId, current.type, {
    account_id: accountId,
    counterparty_person_id: personId,
    due_day: dueDay,
    split_rule_id: input.split_rule_id,
    shares: input.shares,
  });

  const count = input.installments_count ?? current.installments_count;
  const amounts = resolvePatchAmounts(current, input, count);

  const split = await resolveManualSplit(
    tx,
    workspaceId,
    amounts.installment_amount_cents ?? current.installment_amount_cents,
    input,
    current,
  );
  const sharesChanged = sharesKey(split.shares) !== sharesKey(current.shares);

  const sent = new Set(Object.keys(input));
  const refs = {
    type: current.type,
    account_id: accountId,
    category_id: input.category_id !== undefined ? input.category_id : current.category_id,
    counterparty_person_id: personId,
    split_rule_id: split.split_rule_id,
  };
  // Referência arquivada que não mudou não impede a edição; conta nova arquivada tem `issue` próprio.
  const changed = new Set(
    ['category_id', 'counterparty_person_id', 'split_rule_id'].filter((f) => sent.has(f)),
  );
  const account = await validateRefs(tx, workspaceId, refs, changed);
  if (sent.has('account_id') && account?.archived) {
    throw businessRule('account_archived', { field: 'account_id' });
  }
  rejectPersonOnCard(personId, account);

  // D-002: a renumeração não pode dar a uma parcela aberta um número que já está num ciclo
  // fechado (o índice único `(plano, número)` impediria recriá-la, e ela sumiria).
  const firstMonth = input.first_reference_month ?? current.first_reference_month;
  const closed = new Set(await listClosedInstallmentNumbers(tx, workspaceId, planId));
  if (closed.size > 0) {
    for (const cycle of await listCyclesToSync(tx, workspaceId)) {
      const n = monthsBetween(cycle.reference_month, firstMonth) + 1;
      if (n >= 1 && n <= count && closed.has(n)) {
        throw businessRule('installment_number_in_closed_cycle', {
          field: 'first_reference_month',
          installment_number: n,
        });
      }
    }
  }

  await updatePlanRow(tx, workspaceId, planId, {
    description: input.description,
    account_id: accountId,
    counterparty_person_id: personId,
    due_day: dueDay,
    category_id: input.category_id,
    split_rule_id: split.split_rule_id,
    ...amounts,
    installments_count: input.installments_count,
    first_reference_month: input.first_reference_month,
    purchase_date: input.purchase_date,
  });

  if (sharesChanged) {
    await saveManualShares(tx, 'installment_plan_shares', workspaceId, planId, split.shares);
  }

  const result = await syncInstallments(tx, {
    wsId: workspaceId,
    planId,
    mode: 'sync',
    previousPurchaseDate: current.purchase_date,
    sharesChanged,
  });

  const row = (await findPlan(tx, workspaceId, planId))!;
  const month = await currentReferenceMonth(tx, workspaceId);
  return { plan: toPlanBody(row, month), ...result };
}

/**
 * Quitação antecipada ou cancelamento (BE-084): o plano para de gerar parcelas e sai da projeção.
 * As parcelas a partir de `effective_reference_month` (padrão: o mês seguinte ao do ciclo aberto)
 * em ciclos não fechados são excluídas (suave). Cancelar de novo não muda nada.
 */
export async function cancelPlan(
  tx: Tx,
  workspaceId: string,
  planId: string,
  input: CancelInstallmentPlanInput,
): Promise<CancelInstallmentPlanResultBody> {
  const current = await findPlan(tx, workspaceId, planId, { forUpdate: true });
  if (!current) throw notFound();
  const month = await currentReferenceMonth(tx, workspaceId);
  if (current.cancelled_at) return { plan: toPlanBody(current, month), deleted: 0 };

  const effective = input?.effective_reference_month ?? addMonths(month, 1);
  await cancelPlanRow(tx, workspaceId, planId);
  const deleted = await softDeleteInstallmentsFrom(tx, workspaceId, planId, effective);

  const row = (await findPlan(tx, workspaceId, planId))!;
  return { plan: toPlanBody(row, month), deleted };
}

/**
 * Exclusão (BE-178, D-026): o plano e todas as parcelas dele somem, pagas ou não. Ciclo fechado não
 * muda, então com parcela em algum deles nada é excluído, e o erro diz quais reabrir.
 */
export async function deletePlan(tx: Tx, workspaceId: string, planId: string): Promise<void> {
  if (!(await findPlan(tx, workspaceId, planId, { forUpdate: true }))) throw notFound();
  const closed = (await lockPlanCycles(tx, workspaceId, planId))
    .filter((c) => c.status === 'closed')
    .map(({ id, label }) => ({ id, label }));
  if (closed.length > 0) throw businessRule('installments_in_closed_cycles', { cycles: closed });
  await softDeletePlan(tx, workspaceId, planId);
}

/**
 * Projeção de término (BE-085): em cada mês, quanto se paga de parcelas e quanto alivia porque
 * algum plano terminou. Planos cancelados não entram.
 */
export async function getProjection(
  tx: Tx,
  workspaceId: string,
  query: ProjectionInput,
): Promise<ProjectionBody> {
  const from = query.from ?? (await currentReferenceMonth(tx, workspaceId));
  return { from, items: await projectionRows(tx, workspaceId, from, query.months) };
}

/**
 * Saldo devedor por credor (BE-086): "pra quitar" e "por mês" de cada conta, ou da pessoa para
 * quem vai o dinheiro (BE-177), sobre os planos ativos no mês. Sem `max_remaining`, o total de `outstanding_cents` é igual ao de BE-080.
 */
export async function getByAccount(
  tx: Tx,
  workspaceId: string,
  query: ByAccountInput,
): Promise<ByAccountBody> {
  const month = query.month ?? (await currentReferenceMonth(tx, workspaceId));
  return {
    reference_month: month,
    items: await outstandingByAccount(tx, workspaceId, month, query.max_remaining),
  };
}
