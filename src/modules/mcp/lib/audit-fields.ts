// O que o agente vê do histórico (BE-211): por tabela, o assunto e o que fazer com cada coluna.
import type { AUDITED_TABLES } from '../../audit/schemas.js';

export type AuditTable = (typeof AUDITED_TABLES)[number];

/** Quem tem acesso a quê não é assunto do agente: estas alterações nunca chegam a ele. */
export const HIDDEN_TABLES = [
  'workspace_members',
  'prepaid_card_shares',
] as const satisfies AuditTable[];
export type ShownTable = Exclude<AuditTable, (typeof HIDDEN_TABLES)[number]>;

export const KINDS = [
  'transaction',
  'statement',
  'person',
  'installment',
  'recurring',
  'cycle',
  'budget',
  'goal',
  'prepaid',
] as const;
export type Kind = (typeof KINDS)[number];

/**
 * Como mostrar o valor. `text`: escrito por pessoas, vai em `user_text`. `flag`: a coluna guarda quando algo
 * foi feito, e só importa se foi. `stamp`: um instante, mostrado como dia. O resto que não é óbvio é o nome
 * atual do que o id aponta.
 */
export type Format =
  'money' | 'number' | 'date' | 'month' | 'stamp' | 'flag' | 'word' | 'text' | Reference;
export type Reference = 'cycle' | 'account' | 'person' | 'category' | 'split_rule' | 'prepaid_card';

/** Valores fixos do banco, em português. */
export const WORDS: Record<string, string> = {
  expense: 'despesa',
  income: 'receita',
  planned: 'planejado',
  open: 'atual',
  closed: 'encerrado',
  opening: 'saldo inicial',
  spend: 'gasto',
  topup: 'recarga',
  adjustment: 'ajuste',
  transfer: 'aporte ou retirada',
};

type Column = readonly [name: string, format: Format] | null;

/** Ids internos e o que o app calcula sozinho. */
const HIDDEN = { id: null, created_at: null } as const;
const AMOUNT = ['valor', 'money'] as const;
const PERSON = ['pessoa', 'person'] as const;
const CYCLE = ['ciclo', 'cycle'] as const;
const ACCOUNT = ['conta', 'account'] as const;
const CATEGORY = ['categoria', 'category'] as const;
const NOTES = ['observações', 'text'] as const;
const DESCRIPTION = ['descrição', 'text'] as const;
const TYPE = ['tipo', 'word'] as const;
const RULE = ['regra de divisão', 'split_rule'] as const;
const COUNTERPARTY = ['com quem', 'person'] as const;
const ARCHIVED = ['arquivado', 'flag'] as const;

/** Toda coluna auditada está aqui: um teste compara com o banco. `null`: decidido não mostrar. */
export const SHOWN: Record<
  ShownTable,
  { kind: Kind; what: string; columns: Record<string, Column> }
> = {
  transactions: {
    kind: 'transaction',
    what: 'lançamento',
    columns: {
      ...HIDDEN,
      cycle_id: CYCLE,
      type: TYPE,
      account_id: ACCOUNT,
      category_id: CATEGORY,
      description: DESCRIPTION,
      amount_cents: AMOUNT,
      occurred_on: ['data', 'date'],
      due_date: ['vencimento', 'date'],
      settled_at: ['pago ou recebido em', 'stamp'],
      counterparty_person_id: COUNTERPARTY,
      paid_by_person_id: ['quem pagou', 'person'],
      split_rule_id: RULE,
      installment_plan_id: null,
      installment_number: ['número da parcela', 'number'],
      recurring_template_id: null,
      notes: NOTES,
      // Vira a ação `deleted` ou `restored`.
      deleted_at: null,
      custom_dates: null,
      custom_amount: null,
    },
  },
  transaction_shares: {
    kind: 'transaction',
    what: 'parte de uma pessoa num lançamento',
    columns: { transaction_id: null, person_id: PERSON, amount_cents: AMOUNT },
  },
  account_statements: {
    kind: 'statement',
    what: 'fatura de cartão',
    columns: {
      ...HIDDEN,
      account_id: ['cartão', 'account'],
      cycle_id: CYCLE,
      closing_date: ['fechamento previsto', 'date'],
      due_date: ['vencimento', 'date'],
      closed_on: ['fechou em', 'date'],
      closed_amount_cents: ['valor cobrado', 'money'],
      settled_at: ['paga em', 'stamp'],
      settled_amount_cents: ['valor pago', 'money'],
      custom_dates: null,
    },
  },
  settlements: {
    kind: 'person',
    what: 'acerto com uma pessoa',
    columns: {
      ...HIDDEN,
      person_id: PERSON,
      cycle_id: CYCLE,
      account_id: ACCOUNT,
      amount_cents: ['valor (positivo: a pessoa pagou; negativo: a pessoa recebeu)', 'money'],
      settled_on: ['data', 'date'],
      notes: NOTES,
    },
  },
  balance_carryovers: {
    kind: 'person',
    what: 'saldo que passou para outro ciclo, de uma pessoa ou da fatura de um cartão',
    columns: {
      ...HIDDEN,
      person_id: PERSON,
      account_id: ['cartão', 'account'],
      from_cycle_id: ['do ciclo', 'cycle'],
      to_cycle_id: ['para o ciclo', 'cycle'],
      amount_cents: ['valor (de uma pessoa: positivo, ela deve; negativo, tem a receber)', 'money'],
    },
  },
  person_cycle_agreements: {
    kind: 'person',
    what: 'valor combinado com uma pessoa no ciclo',
    columns: { person_id: PERSON, cycle_id: CYCLE, amount_cents: AMOUNT },
  },
  installment_plans: {
    kind: 'installment',
    what: 'parcelamento',
    columns: {
      ...HIDDEN,
      type: TYPE,
      description: DESCRIPTION,
      account_id: ACCOUNT,
      category_id: CATEGORY,
      counterparty_person_id: COUNTERPARTY,
      split_rule_id: RULE,
      installment_amount_cents: ['valor da parcela', 'money'],
      first_installment_amount_cents: ['valor da primeira parcela', 'money'],
      installments_count: ['número de parcelas', 'number'],
      total_amount_cents: ['valor total', 'money'],
      first_reference_month: ['mês da primeira parcela', 'month'],
      purchase_date: ['data da compra', 'date'],
      due_day: ['dia do vencimento', 'number'],
      cancelled_at: ['encerrado antes do fim', 'flag'],
      deleted_at: null,
    },
  },
  installment_plan_shares: {
    kind: 'installment',
    what: 'parte de uma pessoa num parcelamento',
    columns: { installment_plan_id: null, person_id: PERSON, amount_cents: AMOUNT },
  },
  recurring_templates: {
    kind: 'recurring',
    what: 'recorrente',
    columns: {
      ...HIDDEN,
      type: TYPE,
      description: DESCRIPTION,
      amount_cents: AMOUNT,
      account_id: ACCOUNT,
      category_id: CATEGORY,
      counterparty_person_id: COUNTERPARTY,
      split_rule_id: RULE,
      day_of_month: ['dia do mês', 'number'],
      starts_on_month: ['primeiro mês', 'month'],
      ends_on_month: ['último mês', 'month'],
      archived_at: ARCHIVED,
    },
  },
  recurring_template_shares: {
    kind: 'recurring',
    what: 'parte de uma pessoa num recorrente',
    columns: { recurring_template_id: null, person_id: PERSON, amount_cents: AMOUNT },
  },
  cycles: {
    kind: 'cycle',
    what: 'ciclo',
    columns: {
      ...HIDDEN,
      label: ['nome', 'text'],
      reference_month: ['mês', 'month'],
      start_date: ['início', 'date'],
      end_date: ['fim', 'date'],
      status: ['situação', 'word'],
      notes: NOTES,
      closed_at: null,
      bank_balance_cents: ['saldo no banco', 'money'],
    },
  },
  budgets: {
    kind: 'budget',
    what: 'orçamento',
    columns: { id: null, category_id: CATEGORY, cycle_id: CYCLE, amount_cents: AMOUNT },
  },
  budget_closures: {
    kind: 'budget',
    what: 'encerramento de um orçamento no ciclo',
    columns: { id: null, category_id: CATEGORY, cycle_id: CYCLE, closed_at: null },
  },
  goals: {
    kind: 'goal',
    what: 'reserva',
    columns: {
      ...HIDDEN,
      name: ['nome', 'text'],
      target_cents: ['objetivo', 'money'],
      initial_balance_cents: ['saldo inicial', 'money'],
      monthly_contribution_cents: ['aporte por mês', 'money'],
      target_date: ['data do objetivo', 'date'],
      color: null,
      notes: NOTES,
      archived_at: ['arquivada', 'flag'],
    },
  },
  goal_cycle_plans: {
    kind: 'goal',
    what: 'valor planejado para uma reserva no ciclo',
    columns: { goal_id: null, cycle_id: CYCLE, planned_cents: AMOUNT },
  },
  goal_movements: {
    kind: 'goal',
    what: 'movimento de uma reserva',
    columns: {
      ...HIDDEN,
      goal_id: null,
      kind: ['tipo', 'word'],
      cycle_id: CYCLE,
      amount_cents: ['valor (positivo: entrou; negativo: saiu)', 'money'],
      occurred_on: ['data', 'date'],
      notes: NOTES,
    },
  },
  prepaid_cards: {
    kind: 'prepaid',
    what: 'cartão pré-pago',
    columns: {
      ...HIDDEN,
      name: ['nome', 'text'],
      color: null,
      topup_cents: ['valor da recarga', 'money'],
      topup_day: ['dia da recarga', 'number'],
      archived_at: ARCHIVED,
    },
  },
  prepaid_movements: {
    kind: 'prepaid',
    what: 'movimento de um cartão pré-pago',
    columns: {
      ...HIDDEN,
      card_id: ['cartão', 'prepaid_card'],
      kind: ['tipo', 'word'],
      amount_cents: ['valor (positivo: entrou; negativo: saiu)', 'money'],
      occurred_on: ['data', 'date'],
      description: DESCRIPTION,
    },
  },
};

export const SHOWN_TABLES = Object.keys(SHOWN) as ShownTable[];
