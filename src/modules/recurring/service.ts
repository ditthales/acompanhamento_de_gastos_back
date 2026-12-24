// Regras de negócio. Recebe o `tx` da transação e chama o repositório.
import type { Tx } from '../../db/tx.js';
import type { IsoDate } from '../../lib/dates.js';
import { dayInCycle } from '../../lib/dates.js';
import { ApiError, businessRule, notFound } from '../../lib/errors.js';
import { currentReferenceMonth } from '../cycles/repository.js';
import {
  manualSharesOf,
  resolveManualSplit,
  saveManualShares,
  type ResolvedSplit,
} from '../split-rules/manual-shares.js';
import { replaceShares } from '../split-rules/shares.js';
import type { AccountRefRow } from '../transactions/repository.js';
import { rejectIncomeOnCard, validateRefs } from '../transactions/refs.js';
import { applyRecurring } from './apply.js';
import {
  archiveTemplate as archiveTemplateRow,
  findTemplate,
  insertTemplate,
  listTemplates as listTemplateRows,
  listPendingRecurringTransactions,
  listWritableCycleIds,
  updateRecurringTransaction,
  updateTemplate as updateTemplateRow,
  type TemplateRow,
} from './repository.js';
import type {
  CreateRecurringTemplateInput,
  CreateRecurringTemplateResultBody,
  ListRecurringTemplatesInput,
  RecurringTemplateListBody,
  RecurringTemplateBody,
  UpdateRecurringTemplateInput,
  UpdateRecurringTemplateResultBody,
} from './schemas.js';

/** Linha do banco → objeto Modelo. `month` é o do ciclo aberto (ou o corrente). */
export function toTemplateBody(row: TemplateRow, month: IsoDate): RecurringTemplateBody {
  return {
    id: row.id,
    type: row.type,
    description: row.description,
    amount_cents: row.amount_cents,
    account_id: row.account_id,
    category_id: row.category_id,
    counterparty_person_id: row.counterparty_person_id,
    split_rule_id: row.split_rule_id,
    shares: row.shares,
    day_of_month: row.day_of_month,
    starts_on_month: row.starts_on_month,
    ends_on_month: row.ends_on_month,
    archived_at: row.archived_at ? row.archived_at.toISOString() : null,
    is_active_now:
      row.archived_at == null &&
      row.starts_on_month <= month &&
      (row.ends_on_month == null || month <= row.ends_on_month),
  };
}

/**
 * Confere as referências como num lançamento (BE-071), que receita não se divide e que não
 * fica em cartão (BE-159). `changed`
 * (BE-092) limita o `archived_reference` aos campos alterados.
 */
export async function validateTemplateRefs(
  tx: Tx,
  workspaceId: string,
  t: {
    type: 'expense' | 'income';
    account_id: string | null;
    category_id: string | null;
    counterparty_person_id: string | null;
  } & ResolvedSplit,
  changed?: ReadonlySet<string>,
): Promise<AccountRefRow | undefined> {
  const account = await validateRefs(tx, workspaceId, t, changed);
  rejectIncomeOnCard(t.type, account);
  if (t.type === 'income' && (t.split_rule_id || t.shares.length > 0)) {
    throw businessRule('income_cannot_be_split', {
      field: t.split_rule_id ? 'split_rule_id' : 'shares',
    });
  }
  return account;
}

/**
 * Cria o modelo (BE-091) e, com `apply_to_open_cycles` (padrão), já gera o lançamento nos ciclos
 * abertos e planejados cujo mês está no intervalo (BE-094).
 */
export async function createTemplate(
  tx: Tx,
  workspaceId: string,
  input: CreateRecurringTemplateInput,
): Promise<CreateRecurringTemplateResultBody> {
  const fields = {
    type: input.type,
    account_id: input.account_id ?? null,
    category_id: input.category_id ?? null,
    counterparty_person_id: input.counterparty_person_id ?? null,
  };
  const split = await resolveManualSplit(tx, workspaceId, input.amount_cents, input);
  await validateTemplateRefs(tx, workspaceId, { ...fields, ...split });

  const id = await insertTemplate(tx, workspaceId, {
    id: input.id,
    ...fields,
    split_rule_id: split.split_rule_id,
    description: input.description,
    amount_cents: input.amount_cents,
    day_of_month: input.day_of_month ?? null,
    starts_on_month: input.starts_on_month,
    ends_on_month: input.ends_on_month ?? null,
  });
  await saveManualShares(tx, 'recurring_template_shares', workspaceId, id, split.shares);

  let generated = 0;
  if (input.apply_to_open_cycles) {
    for (const cycleId of await listWritableCycleIds(tx, workspaceId)) {
      generated += await applyRecurring(tx, { wsId: workspaceId, cycleId, templateId: id });
    }
  }

  const row = (await findTemplate(tx, workspaceId, id))!;
  const month = await currentReferenceMonth(tx, workspaceId);
  return { template: toTemplateBody(row, month), generated_transactions: generated };
}

/**
 * Lista os modelos (BE-090). `totals` soma, por tipo, os ativos agora (não arquivados e com o mês
 * do ciclo aberto no intervalo), independente dos filtros.
 */
export async function listTemplates(
  tx: Tx,
  workspaceId: string,
  query: ListRecurringTemplatesInput,
): Promise<RecurringTemplateListBody> {
  const month = await currentReferenceMonth(tx, workspaceId);
  const all = (
    await listTemplateRows(tx, workspaceId, { includeArchived: query.include_archived })
  ).map((row) => toTemplateBody(row, month));

  const totals = { income_cents: 0, expense_cents: 0 };
  for (const t of all) {
    if (t.is_active_now)
      totals[t.type === 'income' ? 'income_cents' : 'expense_cents'] += t.amount_cents;
  }
  return { items: query.type ? all.filter((t) => t.type === query.type) : all, totals };
}

/**
 * Edita o modelo (BE-092). Validações como na criação, sobre o estado final (atual + mudanças);
 * `archived_reference` só para as referências alteradas. Por padrão vale só para os próximos
 * ciclos. Com `apply_to_pending`, reescreve pelos dados finais do modelo os lançamentos dele ainda
 * pendentes em ciclos não fechados: tipo, descrição, valor, referências, vencimento (pelo
 * `day_of_month`; sem vencimento no cartão), `occurred_on = vencimento ?? início do ciclo` e
 * partes pela regra (BE-045) ou pela divisão manual (BE-169). Os pagos não mudam, nem o
 * vencimento (BE-158) ou o valor e a divisão (BE-173) ajustados à mão.
 */
export async function updateTemplate(
  tx: Tx,
  workspaceId: string,
  templateId: string,
  input: UpdateRecurringTemplateInput,
): Promise<UpdateRecurringTemplateResultBody> {
  const cur = await findTemplate(tx, workspaceId, templateId, { forUpdate: true });
  if (!cur) throw notFound();
  const {
    archived,
    apply_to_pending: applyToPending,
    split_rule_id: ruleInput,
    shares: sharesInput,
    ...fields
  } = input;

  const nextFields = { ...cur };
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) (nextFields as Record<string, unknown>)[key] = value;
  }
  const split = await resolveManualSplit(
    tx,
    workspaceId,
    nextFields.amount_cents,
    { split_rule_id: ruleInput, shares: sharesInput },
    cur,
  );
  const next = { ...nextFields, ...split };
  if (next.ends_on_month != null && next.ends_on_month < next.starts_on_month) {
    throw new ApiError(400, 'VALIDATION_ERROR', undefined, [
      { field: 'ends_on_month', issue: 'must not be before starts_on_month' },
    ]);
  }

  const changed = new Set(
    Object.entries(input)
      .filter(([, value]) => value !== undefined)
      .map(([key]) => key),
  );
  const account = await validateTemplateRefs(tx, workspaceId, next, changed);

  await updateTemplateRow(tx, workspaceId, templateId, {
    ...fields,
    split_rule_id: split.split_rule_id,
    archived_at: archived === false ? null : undefined,
  });
  await saveManualShares(tx, 'recurring_template_shares', workspaceId, templateId, split.shares);

  let updated = 0;
  if (applyToPending) {
    for (const row of await listPendingRecurringTransactions(tx, workspaceId, templateId)) {
      const cycle = { start_date: row.cycle_start_date, end_date: row.cycle_end_date };
      // Cartão é pago pela fatura: o item não tem vencimento próprio (como em BE-094).
      const generated: IsoDate | null =
        next.day_of_month != null && account?.kind !== 'credit_card'
          ? dayInCycle(cycle, next.day_of_month)
          : null;
      // A data que o usuário ajustou neste ciclo fica (BE-158).
      const custom = row.custom_dates && account?.kind !== 'credit_card';
      const dueDate = custom ? row.due_date : generated;
      // O valor e a divisão ajustados neste ciclo também (BE-173), a não ser que o tipo mude.
      const customAmount = row.custom_amount && row.type === next.type;
      await updateRecurringTransaction(tx, workspaceId, row.id, {
        type: next.type,
        description: next.description,
        amount_cents: customAmount ? row.amount_cents : next.amount_cents,
        account_id: next.account_id,
        category_id: next.category_id,
        counterparty_person_id: next.counterparty_person_id,
        split_rule_id: customAmount ? row.split_rule_id : next.split_rule_id,
        occurred_on: custom ? row.occurred_on : (dueDate ?? cycle.start_date),
        due_date: dueDate,
        custom_dates: custom,
        custom_amount: customAmount,
      });
      if (!customAmount) {
        await replaceShares(
          tx,
          workspaceId,
          row.id,
          next.amount_cents,
          next.split_rule_id,
          manualSharesOf(next.shares, next.amount_cents),
        );
      }
      updated++;
    }
  }

  const row = (await findTemplate(tx, workspaceId, templateId))!;
  const month = await currentReferenceMonth(tx, workspaceId);
  return { template: toTemplateBody(row, month), updated_transactions: updated };
}

/**
 * Arquiva o modelo (BE-093): ele para de gerar nos próximos ciclos; os lançamentos já gerados
 * ficam. Já arquivado: nada muda (`204` também).
 */
export async function archiveTemplate(
  tx: Tx,
  workspaceId: string,
  templateId: string,
): Promise<void> {
  if (!(await archiveTemplateRow(tx, workspaceId, templateId))) throw notFound();
}
