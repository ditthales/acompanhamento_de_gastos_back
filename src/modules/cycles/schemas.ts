// Schemas Zod de entrada e saída: fonte única para validação, tipos e OpenAPI.
import { z } from 'zod';
import {
  boolQuery,
  cents as centsInput,
  date,
  month,
  multi,
  uuid,
  WsIdParams,
} from '../../lib/schemas.js';

/** Estado do ciclo (enum `cycle_status` do banco). */
export const CycleStatus = z
  .enum(['planned', 'open', 'closed'], {
    error: () => "must be one of 'planned', 'open', 'closed'",
  })
  .describe(
    '`planned` (ciclo futuro em simulação, ou fechado que foi reaberto), `open` (o ciclo atual, ' +
      'no máximo um por workspace) ou `closed` (somente leitura).',
  );

export type CycleStatusValue = z.output<typeof CycleStatus>;

/**
 * Ciclo de fatura: o equivalente a uma aba mensal da planilha. Reusado pelas rotas de ciclos
 * (BE-050 a BE-064).
 */
export const Cycle = z
  .object({
    id: uuid,
    label: z.string().describe('Nome do ciclo, como o da aba (`dez-26-jan-27`).'),
    reference_month: month.describe('Dia 1 do mês em que o ciclo começa. Único no workspace.'),
    start_date: date.describe('Primeiro dia do ciclo.'),
    end_date: date.describe('Último dia do ciclo (inclusive).'),
    status: CycleStatus,
    notes: z.string().nullable().describe('Observações livres.'),
    created_at: z.iso.datetime({ offset: true }).describe('Quando o ciclo foi criado.'),
    closed_at: z.iso
      .datetime({ offset: true })
      .nullable()
      .describe('Quando o ciclo foi fechado; `null` se não está fechado.'),
  })
  .meta({
    id: 'Cycle',
    description: 'Ciclo de fatura (uma aba mensal da planilha).',
    examples: [
      {
        id: 'e4000000-0000-4000-8000-000000000001',
        label: 'dez-26-jan-27',
        reference_month: '2026-12-01',
        start_date: '2026-12-05',
        end_date: '2027-01-04',
        status: 'open',
        notes: null,
        created_at: '2026-12-05T10:00:00Z',
        closed_at: null,
      },
    ],
  });

export type CycleBody = z.output<typeof Cycle>;

/** Resposta de `GET {ws}/cycles` (BE-050). */
export const CycleList = z
  .object({
    items: z
      .array(Cycle)
      .describe('Mais novo primeiro (`reference_month` decrescente), como as abas da planilha.'),
  })
  .meta({
    id: 'CycleList',
    description: 'Ciclos do workspace, do mais novo para o mais antigo.',
    examples: [
      {
        items: [
          {
            id: 'e4000000-0000-4000-8000-000000000002',
            label: 'jan-fev-27',
            reference_month: '2027-01-01',
            start_date: '2027-01-05',
            end_date: '2027-02-04',
            status: 'planned',
            notes: null,
            created_at: '2026-12-05T10:00:00Z',
            closed_at: null,
          },
          {
            id: 'e4000000-0000-4000-8000-000000000001',
            label: 'dez-26-jan-27',
            reference_month: '2026-12-01',
            start_date: '2026-12-05',
            end_date: '2027-01-04',
            status: 'open',
            notes: null,
            created_at: '2026-12-05T10:00:00Z',
            closed_at: null,
          },
        ],
      },
    ],
  });

export type CycleListBody = z.output<typeof CycleList>;

/** Query de `GET {ws}/cycles` (BE-050). */
export const ListCyclesQuery = z.strictObject({
  status: multi(CycleStatus)
    .optional()
    .describe('Filtra pelo estado. Aceita vários: `status=open&status=planned`. Sem ele, todos.'),
  from: month
    .optional()
    .describe('Só ciclos com `reference_month` ≥ este mês (dia 1, `YYYY-MM-01`).'),
  to: month
    .optional()
    .describe(
      'Só ciclos com `reference_month` ≤ este mês (dia 1, `YYYY-MM-01`). Para ver ciclos mais ' +
        'antigos, peça de novo com `to` = mês anterior ao último recebido.',
    ),
  limit: z.coerce
    .number({ error: () => 'must be an integer between 1 and 120' })
    .int('must be an integer between 1 and 120')
    .min(1, 'must be an integer between 1 and 120')
    .max(120, 'must be an integer between 1 and 120')
    .default(24)
    .describe('Quantos ciclos devolver, de 1 a 120. Padrão 24.'),
});

export type ListCyclesInput = z.output<typeof ListCyclesQuery>;

/** Query de `GET {ws}/cycles/suggest` (BE-051). */
export const SuggestCycleQuery = z.strictObject({
  date: date.describe('Data do lançamento (`YYYY-MM-DD`). Obrigatória.'),
  account_id: uuid
    .optional()
    .describe(
      'Conta do lançamento (opcional). Se for cartão de crédito, a compra vai para o ciclo em ' +
        'que a fatura dela vence. Conta de outro workspace dá ' +
        '`422 INVALID_REFERENCE`.',
    ),
});

export type SuggestCycleInput = z.output<typeof SuggestCycleQuery>;

/** Referência ao ciclo sugerido (BE-051). */
export const CycleRef = Cycle.pick({
  id: true,
  label: true,
  reference_month: true,
  status: true,
}).meta({ id: 'CycleRef', description: 'Referência a um ciclo: id, nome, mês e estado.' });

export type CycleRefBody = z.output<typeof CycleRef>;

/** Motivo da sugestão de ciclo (BE-051). */
export const SuggestReason = z
  .enum(['date_in_cycle', 'after_card_closing', 'no_cycle_for_date'])
  .describe(
    '`date_in_cycle`: o ciclo que contém a data. `after_card_closing`: compra no cartão cuja ' +
      'fatura vence em outro ciclo, em geral o seguinte (`cycle` pode ser `null` se ele ainda ' +
      'não existe). `no_cycle_for_date`: nenhum ciclo contém a data.',
  );

export type SuggestReasonValue = z.output<typeof SuggestReason>;

/** Resposta de `GET {ws}/cycles/suggest` (BE-051). */
export const CycleSuggestion = z
  .object({
    cycle: CycleRef.nullable().describe(
      'O ciclo sugerido, ou `null` quando ele ainda não existe (o frontend oferece "criar ciclo").',
    ),
    reference_month: month.describe(
      'Mês de referência do ciclo sugerido. Quando `cycle` é `null` por `no_cycle_for_date`, é ' +
        'uma aproximação: o dia 1 do mês da data (a API não sabe em que dia os ciclos começam).',
    ),
    reason: SuggestReason,
  })
  .meta({
    id: 'CycleSuggestion',
    description: 'Em qual ciclo cai um lançamento, pela data e pelo cartão.',
    examples: [
      {
        cycle: {
          id: 'e4000000-0000-4000-8000-000000000003',
          label: 'jan-fev-27',
          reference_month: '2027-01-01',
          status: 'planned',
        },
        reference_month: '2027-01-01',
        reason: 'after_card_closing',
      },
      { cycle: null, reference_month: '2027-03-01', reason: 'no_cycle_for_date' },
    ],
  });

export type CycleSuggestionBody = z.output<typeof CycleSuggestion>;

/** Resposta de `GET {ws}/cycles/{id}` (BE-053): o ciclo e os vizinhos para navegar entre meses. */
export const CycleDetail = Cycle.extend({
  previous_id: uuid
    .nullable()
    .describe('Ciclo anterior pelo `reference_month`; `null` se este é o primeiro.'),
  next_id: uuid
    .nullable()
    .describe('Ciclo seguinte pelo `reference_month`; `null` se este é o último.'),
}).meta({
  id: 'CycleDetail',
  description: 'Ciclo com os ids do anterior e do seguinte, para navegar entre os meses.',
  examples: [
    {
      id: 'e4000000-0000-4000-8000-000000000001',
      label: 'dez-26-jan-27',
      reference_month: '2026-12-01',
      start_date: '2026-12-05',
      end_date: '2027-01-04',
      status: 'open',
      notes: null,
      created_at: '2026-12-05T10:00:00Z',
      closed_at: null,
      previous_id: 'e4000000-0000-4000-8000-000000000000',
      next_id: 'e4000000-0000-4000-8000-000000000002',
    },
  ],
});

export type CycleDetailBody = z.output<typeof CycleDetail>;

/** Corpo de `POST {ws}/cycles` (BE-052). */
export const CreateCycleBody = z
  .strictObject({
    id: uuid.optional().describe('Gerado pelo cliente (opcional). Repetido dá `409 DUPLICATE_ID`.'),
    reference_month: month.describe(
      'Dia 1 do mês em que o ciclo começa (`YYYY-MM-01`). Único no workspace ' +
        '(`409 REFERENCE_MONTH_TAKEN`).',
    ),
    start_date: date
      .optional()
      .describe(
        'Primeiro dia. Padrão: o dia seguinte ao fim do ciclo anterior; sem anterior, o próprio ' +
          '`reference_month`.',
      ),
    end_date: date.optional().describe('Último dia. Padrão: `start_date` + 1 mês − 1 dia.'),
    label: z
      .string({ error: () => 'must be a string' })
      .trim()
      .min(1, 'must be at least 1 character')
      .max(40, 'must be at most 40 characters')
      .optional()
      .describe('Nome do ciclo. Padrão: como as abas (`dez-26`, `nov-dez-26`, `dez-26-jan-27`).'),
    status: z
      .enum(['planned', 'open'], { error: () => "must be one of 'planned', 'open'" })
      .default('planned')
      .describe('`planned` (padrão) ou `open`. Só pode haver um `open` por workspace.'),
    close_current: z
      .boolean({ error: () => 'must be a boolean' })
      .default(false)
      .describe(
        'Com `status = open`: fecha o ciclo aberto atual na mesma transação. Sem isso, havendo ' +
          'um aberto, dá `409 OPEN_CYCLE_EXISTS`.',
      ),
    notes: z
      .string({ error: () => 'must be a string' })
      .max(1000, 'must be at most 1000 characters')
      .nullable()
      .optional()
      .describe('Observações livres, até 1000 caracteres.'),
  })
  .refine((c) => !c.start_date || !c.end_date || c.end_date >= c.start_date, {
    path: ['end_date'],
    message: 'must not be before start_date',
  })
  .meta({
    id: 'CreateCycle',
    description: 'Abre um ciclo novo. Só `reference_month` é obrigatório.',
    examples: [{ reference_month: '2027-01-01', status: 'planned' }],
  });

export type CreateCycleInput = z.output<typeof CreateCycleBody>;

/** Resposta de `POST {ws}/cycles` (BE-052): o ciclo e o que foi gerado nele. */
export const CreatedCycle = z
  .object({
    cycle: Cycle,
    generated: z
      .object({
        statements: z.number().int().describe('Faturas criadas, uma por cartão ativo.'),
        recurring_transactions: z
          .number()
          .int()
          .describe('Lançamentos criados a partir dos recorrentes ativos no mês.'),
        installment_transactions: z
          .number()
          .int()
          .describe('Parcelas de parcelamentos que caem no mês.'),
        goal_contributions: z
          .number()
          .int()
          .describe('Reservas com aporte planejado para o ciclo.'),
        carryovers: z
          .number()
          .int()
          .describe('Saldos de pessoas e restos de fatura trazidos de ciclos fechados anteriores.'),
      })
      .describe('Contadores do que o ciclo novo ganhou.'),
  })
  .meta({
    id: 'CreatedCycle',
    description: 'Ciclo criado, com as faturas, recorrentes, parcelas e aportes gerados.',
    examples: [
      {
        cycle: {
          id: 'e4000000-0000-4000-8000-000000000003',
          label: 'jan-fev-27',
          reference_month: '2027-01-01',
          start_date: '2027-01-05',
          end_date: '2027-02-04',
          status: 'planned',
          notes: null,
          created_at: '2026-12-15T12:00:00Z',
          closed_at: null,
        },
        generated: {
          statements: 6,
          recurring_transactions: 9,
          installment_transactions: 23,
          goal_contributions: 1,
          carryovers: 2,
        },
      },
    ],
  });

export type CreatedCycleBody = z.output<typeof CreatedCycle>;

/**
 * Corpo de `PATCH {ws}/cycles/{id}` (BE-054). Todos opcionais; `{}` devolve o ciclo como está.
 * `reference_month` e `status` não mudam por aqui (`400`): o status tem rotas próprias.
 */
export const UpdateCycleBody = z
  .strictObject({
    label: z
      .string({ error: () => 'must be a string' })
      .trim()
      .min(1, 'must be at least 1 character')
      .max(40, 'must be at most 40 characters')
      .optional()
      .describe('Nome novo. Pode mudar mesmo com o ciclo fechado.'),
    notes: z
      .string({ error: () => 'must be a string' })
      .max(1000, 'must be at most 1000 characters')
      .nullable()
      .optional()
      .describe('Observações, até 1000 caracteres. `null` apaga. Pode mudar com o ciclo fechado.'),
    start_date: date.optional().describe('Novo primeiro dia. Ciclo fechado dá `409 CYCLE_CLOSED`.'),
    end_date: date.optional().describe('Novo último dia. Ciclo fechado dá `409 CYCLE_CLOSED`.'),
  })
  .meta({
    id: 'UpdateCycle',
    description: 'Edita nome, notas e datas de um ciclo. Só os campos enviados mudam.',
    examples: [{ notes: 'fatura do Inter atrasou' }, { end_date: '2027-01-06' }],
  });

export type UpdateCycleInput = z.output<typeof UpdateCycleBody>;

/** Resposta de `PATCH {ws}/cycles/{id}` (BE-054). */
export const UpdatedCycle = Cycle.extend({
  transactions_outside_range: z
    .number()
    .int()
    .describe(
      'Lançamentos do ciclo cuja data ficou fora do novo intervalo. Eles **não** são movidos; o ' +
        'frontend avisa. 0 quando as datas não mudaram.',
    ),
  due_dates_updated: z
    .number()
    .int()
    .describe(
      'Faturas e lançamentos pendentes que mudaram de vencimento com as novas datas. 0 quando as ' +
        'datas não mudaram.',
    ),
}).meta({
  id: 'UpdatedCycle',
  description: 'Ciclo editado, com quantos lançamentos ficaram fora das novas datas.',
  examples: [
    {
      id: 'e4000000-0000-4000-8000-000000000001',
      label: 'dez-26-jan-27',
      reference_month: '2026-12-01',
      start_date: '2026-12-05',
      end_date: '2027-01-02',
      status: 'open',
      notes: null,
      created_at: '2026-12-05T10:00:00Z',
      closed_at: null,
      transactions_outside_range: 2,
      due_dates_updated: 5,
    },
  ],
});

export type UpdatedCycleBody = z.output<typeof UpdatedCycle>;

/** Corpo (opcional) de `POST {ws}/cycles/{id}/open` (BE-055). */
export const OpenCycleBody = z
  .strictObject({
    close_current: z
      .boolean({ error: () => 'must be a boolean' })
      .default(false)
      .describe(
        'Fecha o ciclo aberto atual na mesma transação. Sem isso, havendo outro aberto, dá ' +
          '`409 OPEN_CYCLE_EXISTS`.',
      ),
  })
  .nullish()
  .meta({
    id: 'OpenCycle',
    description: 'Opções para tornar um ciclo planejado o atual. O corpo pode ser omitido.',
    examples: [{ close_current: true }],
  });

export type OpenCycleInput = z.output<typeof OpenCycleBody>;

/** Query de `POST {ws}/cycles/{id}/close` (BE-056). */
export const CloseCycleQuery = z.strictObject({
  dry_run: boolQuery
    .default(false)
    .describe('`true` não fecha: devolve o ciclo e os itens pendentes, para conferir antes.'),
});

export type CloseCycleQueryInput = z.output<typeof CloseCycleQuery>;

/** Situação da fatura (BE-116). */
export const StatementStatus = z
  .enum(['open', 'partial', 'paid'])
  .describe(
    '`open`: sem pagamento registrado. `partial`: há pagamento, mas ainda falta (pagamento parcial ' +
      'ou compra depois de pagar). `paid`: nada falta.',
  );

export type StatementStatusValue = z.output<typeof StatementStatus>;

const pendingCents = z
  .number()
  .int()
  .describe('Quanto ainda falta pagar ou receber, em centavos. Quitado: 0.');

/** Item do checklist ainda não quitado (BE-056). */
export const PendingItem = z
  .object({
    item_kind: z
      .enum(['statement', 'transaction', 'goal_contribution'])
      .describe(
        '`statement` (fatura de cartão), `transaction` (conta, empréstimo ou receita fora do ' +
          'cartão) ou `goal_contribution` (aporte numa reserva).',
      ),
    item_id: uuid.describe('Id da fatura, do lançamento ou da reserva, conforme `item_kind`.'),
    label: z.string().describe('Nome do cartão, descrição do lançamento ou nome da reserva.'),
    type: z.enum(['expense', 'income']).describe('`expense` (a pagar) ou `income` (a receber).'),
    due_date: date.nullable().describe('Vencimento, quando houver.'),
    amount_cents: z
      .number()
      .int()
      .describe('O que falta, em centavos, e não o valor cheio de uma fatura paga em parte.'),
    pending_cents: pendingCents,
  })
  .meta({ id: 'PendingItem', description: 'Item do checklist do ciclo ainda não quitado.' });

const carryoverTarget = z
  .object({ id: uuid, label: z.string() })
  .nullable()
  .describe('Ciclo que recebe; `null` se ainda não existe (passa quando ele for criado).');

/** Saldo que passa de um ciclo que fecha para o seguinte (BE-113). */
export const CycleCarryover = z
  .discriminatedUnion('kind', [
    z.object({
      kind: z.literal('person').describe('Saldo de uma pessoa.'),
      person_id: uuid.describe('A pessoa.'),
      label: z.string().describe('Nome da pessoa.'),
      amount_cents: z
        .number()
        .int()
        .describe('Valor que passa. Positivo: ela me deve. Negativo: eu devo a ela.'),
      to_cycle: carryoverTarget,
    }),
    z.object({
      kind: z.literal('statement').describe('Resto de uma fatura paga em parte.'),
      account_id: uuid.describe('O cartão.'),
      label: z.string().describe('Nome do cartão.'),
      amount_cents: z.number().int().describe('O que falta pagar, que entra na fatura seguinte.'),
      to_cycle: carryoverTarget,
    }),
  ])
  .meta({
    id: 'CycleCarryover',
    description:
      'O que passa de um ciclo que fecha para o próximo não fechado: o saldo de uma pessoa ou o ' +
      'resto de uma fatura paga em parte.',
  });

export type CycleCarryoverBody = z.output<typeof CycleCarryover>;

/** Resposta de `POST {ws}/cycles/{id}/close` (BE-056). */
export const ClosedCycle = z
  .object({
    cycle: Cycle,
    pending_items: z
      .array(PendingItem)
      .describe(
        'Faturas, lançamentos e aportes não quitados do ciclo. Não impedem o fechamento; o ' +
          'frontend avisa. Receitas primeiro, depois por vencimento. O aporte não feito não ' +
          'passa para o ciclo seguinte. O saldo das pessoas e a fatura paga ' +
          'em parte vêm em `carryovers`; a fatura sem pagamento registrado fica aqui.',
      ),
    carryovers: z
      .array(CycleCarryover)
      .describe('O que passa para o ciclo seguinte: pessoas e depois faturas, por nome.'),
  })
  .meta({
    id: 'ClosedCycle',
    description:
      'Ciclo fechado (ou que seria fechado, com `dry_run`), o que ficou pendente e o que passa ' +
      'para o seguinte.',
    examples: [
      {
        cycle: {
          id: 'e4000000-0000-4000-8000-000000000002',
          label: 'nov-dez-26',
          reference_month: '2026-11-01',
          start_date: '2026-11-05',
          end_date: '2026-12-04',
          status: 'closed',
          notes: null,
          created_at: '2026-11-05T10:00:00Z',
          closed_at: '2026-12-15T12:00:00Z',
        },
        pending_items: [
          {
            item_kind: 'statement',
            item_id: 'f5000000-0000-4000-8000-000000000001',
            label: 'Nubank',
            type: 'expense',
            due_date: '2026-12-10',
            amount_cents: 154320,
            pending_cents: 154320,
          },
        ],
        carryovers: [
          {
            kind: 'person',
            person_id: 'a1000000-0000-4000-8000-000000000002',
            label: 'Laís',
            amount_cents: 90000,
            to_cycle: { id: 'e4000000-0000-4000-8000-000000000001', label: 'dez-26-jan-27' },
          },
          {
            kind: 'statement',
            account_id: 'c2000000-0000-4000-8000-000000000001',
            label: 'Inter',
            amount_cents: 6000,
            to_cycle: { id: 'e4000000-0000-4000-8000-000000000001', label: 'dez-26-jan-27' },
          },
        ],
      },
    ],
  });

export type ClosedCycleBody = z.output<typeof ClosedCycle>;

const cents = (description: string) => z.number().int().describe(description);

/** Resposta de `GET {ws}/cycles/{id}/summary` (BE-058): o Resumo do mês da planilha. */
export const CycleSummary = z
  .object({
    cycle_id: z.uuid(),
    pending_income_cents: cents(
      'Receitas ainda não recebidas (inclui valores a receber de pessoas).',
    ),
    pending_expense_cents: cents(
      'Despesas ainda não pagas (faturas, contas, o que eu devo a pessoas e o reservado nos orçamentos).',
    ),
    bank_balance_cents: cents(
      'Saldo no banco: o informado, mais o que entrou e menos o que saiu desde então. `null` se não ' +
        'foi informado. Não está nas receitas.',
    ).nullable(),
    projected_balance_cents: cents(
      '`bank_balance_cents + pending_income_cents − pending_expense_cents`. Sem saldo no banco, só o ' +
        'que falta receber menos o que falta pagar.',
    ),
    total_income_cents: cents(
      'As receitas do ciclo, recebidas ou não. De quem combinou um valor, conta o que já pagou mais o ' +
        'que falta do combinado: o resto está em `deferred_income_cents`.',
    ),
    total_expense_cents: cents('Todas as despesas do ciclo, pagas ou não.'),
    deferred_income_cents: cents(
      'O que passa dos valores combinados e fica para o próximo ciclo. Não está nas receitas acima.',
    ),
    budget_reserved_cents: cents(
      'O que falta gastar dos orçamentos abertos. Já está nas despesas acima.',
    ),
    pending_count: z.number().int().describe('Itens do checklist ainda não quitados.'),
    items_count: z.number().int().describe('Total de itens do checklist.'),
  })
  .meta({
    id: 'CycleSummary',
    description:
      'Resumo do mês: o que há no banco, o que falta receber, o que falta pagar e o saldo projetado. ' +
      'Valores em centavos; num ciclo vazio, tudo 0 e o saldo no banco `null`.',
    examples: [
      {
        cycle_id: 'e4000000-0000-4000-8000-000000000001',
        pending_income_cents: 1250000,
        pending_expense_cents: 980000,
        bank_balance_cents: 150000,
        projected_balance_cents: 420000,
        total_income_cents: 1400000,
        total_expense_cents: 1210000,
        deferred_income_cents: 0,
        budget_reserved_cents: 8000,
        pending_count: 9,
        items_count: 17,
      },
    ],
  });

export type CycleSummaryBody = z.output<typeof CycleSummary>;

/** Corpo de `PUT {ws}/cycles/{id}/bank-balance` (BE-194). */
export const PutBankBalanceBody = z
  .strictObject({
    balance_cents: centsInput.describe('Quanto há no banco agora. Negativo: cheque especial.'),
  })
  .meta({
    id: 'PutBankBalance',
    description: 'Quanto há no banco agora.',
    examples: [{ balance_cents: 150000 }],
  });

/** Corpo de `POST {ws}/cycles/{id}/bank-balance/adjust` (BE-194). */
export const AdjustBankBalanceBody = z
  .strictObject({
    amount_cents: centsInput
      .refine((value) => value !== 0, 'must not be 0')
      .describe('Positivo soma no saldo; negativo tira.'),
  })
  .meta({
    id: 'AdjustBankBalance',
    description: 'Quanto somar ou tirar do saldo no banco.',
    examples: [{ amount_cents: -5000 }, { amount_cents: 20000 }],
  });

/** Query de `GET {ws}/cycles/{id}/checklist` (BE-059). */
export const ChecklistQuery = z.strictObject({
  type: z
    .enum(['expense', 'income'], { error: () => "must be one of 'expense', 'income'" })
    .optional()
    .describe('Só despesas (`expense`) ou só receitas (`income`). Sem ele, as duas listas.'),
  pending_only: boolQuery.default(false).describe('`true` traz só os itens ainda não quitados.'),
});

export type ChecklistQueryInput = z.output<typeof ChecklistQuery>;

/** O que veio da fatura anterior e o que passou para a seguinte (BE-117). */
const statementCarryFields = {
  carried_in_cents: z
    .number()
    .int()
    .describe('Resto da fatura anterior, já somado em `amount_cents`. Não é lançamento.'),
  carried_out_cents: z
    .number()
    .int()
    .describe('Resto que passou para a fatura seguinte quando o ciclo fechou.'),
};

/** Fechamento real da fatura (BE-197). */
const statementCloseFields = {
  closed_on: date
    .nullable()
    .describe(
      'Dia em que a fatura fechou de verdade, informado em `POST {ws}/statements/{id}/close`; `null` ' +
        'enquanto ela é só uma projeção.',
    ),
  projected_cents: z
    .number()
    .int()
    .describe(
      'Soma das despesas do cartão no ciclo (estornos reduzem), mais `carried_in_cents`. Igual a ' +
        '`amount_cents` até a fatura ser fechada; depois, a diferença é `amount_cents − projected_cents`.',
    ),
};

const checklistBase = {
  item_id: uuid,
  label: z
    .string()
    .describe('Nome do cartão, da pessoa, da reserva ou da categoria, ou descrição do lançamento.'),
  type: z.enum(['expense', 'income']).describe('`expense` (a pagar) ou `income` (a receber).'),
  due_date: date.nullable().describe('Vencimento, quando houver.'),
  amount_cents: z.number().int().describe('Valor em centavos.'),
  pending_cents: pendingCents,
  is_settled: z.boolean().describe('Já marcado como pago (a coluna `pg` da planilha).'),
};

const customDates = z
  .boolean()
  .describe('A data foi ajustada à mão neste ciclo: nenhum recálculo mexe nela.');

/** Fatura de cartão no checklist (BE-059). Marca-se paga com `POST {ws}/statements/{id}/settle`. */
export const ChecklistStatementItem = z
  .object({
    item_kind: z.literal('statement'),
    ...checklistBase,
    item_id: uuid.describe('Id da fatura (`account_statements.id`).'),
    account_id: uuid.describe('O cartão.'),
    custom_dates: customDates,
    settled_amount_cents: z
      .number()
      .int()
      .nullable()
      .describe('Total já pago; `null` se não há pagamento registrado.'),
    status: StatementStatus,
    ...statementCarryFields,
    ...statementCloseFields,
  })
  .meta({
    id: 'ChecklistStatementItem',
    description: 'Fatura de cartão. Marcar como paga: `POST {ws}/statements/{id}/settle`.',
  });

/** Lançamento fora do cartão (BE-059). Marca-se pago com `POST {ws}/transactions/{id}/settle`. */
export const ChecklistTransactionItem = z
  .object({
    item_kind: z.literal('transaction'),
    ...checklistBase,
    item_id: uuid.describe('Id do lançamento (`transactions.id`).'),
    account_id: uuid.nullable().describe('A conta, se houver.'),
    category_id: uuid.nullable().describe('A categoria, se houver.'),
    custom_dates: customDates,
    recurring_template_id: uuid
      .nullable()
      .describe('O recorrente que gerou o lançamento, se houver.'),
    custom_amount: z
      .boolean()
      .describe('O valor do recorrente foi ajustado à mão neste ciclo: a edição dele não o muda.'),
    installment_plan_id: uuid.nullable().describe('O parcelamento de que é parcela, se for.'),
  })
  .meta({
    id: 'ChecklistTransactionItem',
    description:
      'Conta, empréstimo ou receita fora do cartão. Marcar como pago: ' +
      '`POST {ws}/transactions/{id}/settle`.',
  });

/** O combinado e o que veio do ciclo anterior, nos itens de pessoa (BE-114). */
const expectedFields = {
  received_cents: z
    .number()
    .int()
    .describe('O que ela já me pagou no ciclo: acertos e receitas com ela.'),
  deferred_cents: z
    .number()
    .int()
    .describe(
      'O que passa do combinado e fica previsto no próximo ciclo. Não foi recebido; 0 sem combinado.',
    ),
  agreed_cents: z
    .number()
    .int()
    .nullable()
    .describe('Quanto a pessoa combinou pagar no ciclo; `null` sem combinado.'),
  carried_in_cents: z
    .number()
    .int()
    .describe('Saldo que veio de um ciclo fechado; já está em `amount_cents`.'),
  forecast_in_cents: z
    .number()
    .int()
    .describe(
      'Previsto do ciclo anterior ainda não fechado: o que passa do combinado lá, inclusive o ' +
        'que já tinha chegado previsto nele. Já está em `amount_cents`.',
    ),
};

/** Valor a receber de uma pessoa (BE-059). Quita-se com `POST {ws}/settlements` pelo saldo. */
export const ChecklistReceivableItem = z
  .object({
    item_kind: z.literal('receivable'),
    ...checklistBase,
    item_id: uuid.describe('Id da pessoa (`people.id`).'),
    owed_cents: z
      .number()
      .int()
      .describe('Quanto a pessoa me paga no ciclo: as partes dela e as receitas com ela.'),
    settled_cents: z
      .number()
      .int()
      .describe('O que já foi acertado no ciclo: o que ela pagou menos o que eu paguei a ela.'),
    ...expectedFields,
  })
  .meta({
    id: 'ChecklistReceivableItem',
    description:
      'O que uma pessoa me paga no ciclo: o saldo dela, se positivo, mais o que ela já pagou. ' +
      'Receita com `counterparty_person_id` entra aqui, e não como `transaction`. ' +
      '`pending_cents` é o que falta (com combinado, só o que ainda conta no ciclo) e `due_date`, o ' +
      'primeiro vencimento pendente entre as receitas com ela. Quitar: `POST {ws}/settlements` com ' +
      '`amount_cents` = `pending_cents`. Se eu também paguei algo a ela, há um `payable` à parte.',
  });

/** Valor que eu devo a uma pessoa (BE-110). Quita-se com `POST {ws}/settlements` pelo saldo. */
export const ChecklistPayableItem = z
  .object({
    item_kind: z.literal('payable'),
    ...checklistBase,
    item_id: uuid.describe('Id da pessoa (`people.id`).'),
    owed_cents: z
      .number()
      .int()
      .describe('Quanto a pessoa me paga no ciclo: as partes dela e as receitas com ela.'),
    settled_cents: z
      .number()
      .int()
      .describe('O que já foi acertado no ciclo: o que ela pagou menos o que eu paguei a ela.'),
    ...expectedFields,
  })
  .meta({
    id: 'ChecklistPayableItem',
    description:
      'O que eu pago a uma pessoa no ciclo: o saldo, se negativo, mais o que eu já paguei a ela. ' +
      'Despesa fora do cartão com `counterparty_person_id` entra aqui, e não como `transaction`. ' +
      '`due_date` é o primeiro vencimento pendente entre elas. Quitar: `POST {ws}/settlements` com ' +
      '`settle_balance: true` (grava um acerto negativo).',
  });

/** Aporte do ciclo numa reserva (M8): conta a pagar, porque o dinheiro deixa de estar disponível. */
export const ChecklistGoalContributionItem = z
  .object({
    item_kind: z.literal('goal_contribution'),
    ...checklistBase,
    item_id: uuid.describe('Id da reserva (`goals.id`).'),
    planned_cents: z.number().int().describe('Aporte planejado para o ciclo.'),
    deposited_cents: z.number().int().describe('Quanto já foi aportado no ciclo.'),
  })
  .meta({
    id: 'ChecklistGoalContributionItem',
    description:
      'Aporte numa reserva. `amount_cents` é o maior entre planejado e aportado, e ' +
      '`pending_cents`, o que falta do planejado. Marcar: `POST {ws}/goals/{id}/movements` com ' +
      '`fulfill_plan: true` e o `cycle_id`.',
  });

/** Total retirado de uma reserva no ciclo (M8): dinheiro que voltou a ficar disponível. */
export const ChecklistGoalWithdrawalItem = z
  .object({
    item_kind: z.literal('goal_withdrawal'),
    ...checklistBase,
    item_id: uuid.describe('Id da reserva (`goals.id`).'),
  })
  .meta({
    id: 'ChecklistGoalWithdrawalItem',
    description:
      'Total retirado de uma reserva no ciclo. Vem sempre quitado e não muda o saldo projetado.',
  });

/** O que falta gastar de um orçamento aberto (BE-167). Sai da lista ao fechar o orçamento. */
export const ChecklistBudgetItem = z
  .object({
    item_kind: z.literal('budget'),
    ...checklistBase,
    item_id: uuid.describe('Id da categoria (`categories.id`); no orçamento geral, o do ciclo.'),
    category_id: uuid.nullable().describe('`null` é o orçamento geral.'),
    limit_cents: z.number().int().describe('Limite que vale no ciclo.'),
    spent_cents: z
      .number()
      .int()
      .describe('A minha parte do que já foi gasto. Já está nos outros itens.'),
  })
  .meta({
    id: 'ChecklistBudgetItem',
    description:
      'Reserva de um orçamento aberto: `amount_cents` é o que falta gastar do limite. Não se marca ' +
      'como paga: diminui com os gastos e sai com ' +
      '`POST {ws}/cycles/{id}/budgets/{categoryId}/close`.',
  });

export const ChecklistItem = z.discriminatedUnion('item_kind', [
  ChecklistStatementItem,
  ChecklistTransactionItem,
  ChecklistReceivableItem,
  ChecklistPayableItem,
  ChecklistGoalContributionItem,
  ChecklistGoalWithdrawalItem,
  ChecklistBudgetItem,
]);

export type ChecklistItemBody = z.output<typeof ChecklistItem>;

/** Resposta de `GET {ws}/cycles/{id}/checklist` (BE-059). */
export const CycleChecklist = z
  .object({
    expenses: z
      .array(ChecklistItem)
      .describe('Despesas: pendentes primeiro, depois por vencimento e nome.'),
    incomes: z
      .array(ChecklistItem)
      .describe('Receitas: pendentes primeiro, depois por vencimento e nome.'),
  })
  .meta({
    id: 'CycleChecklist',
    description:
      'Checklist de despesas e receitas do ciclo (a coluna `pg` da planilha). Cada item diz, ' +
      'por `item_kind`, como marcá-lo como pago.',
    examples: [
      {
        expenses: [
          {
            item_kind: 'statement',
            item_id: '60000000-0000-4000-8000-000000000001',
            label: 'Inter',
            type: 'expense',
            due_date: '2027-01-10',
            amount_cents: 412350,
            pending_cents: 412350,
            is_settled: false,
            account_id: 'c2000000-0000-4000-8000-000000000001',
            custom_dates: false,
            settled_amount_cents: null,
            status: 'open',
            carried_in_cents: 0,
            carried_out_cents: 0,
          },
          {
            item_kind: 'transaction',
            item_id: '70000000-0000-4000-8000-000000000010',
            label: 'Condomínio',
            type: 'expense',
            due_date: '2026-12-10',
            amount_cents: 65000,
            pending_cents: 0,
            is_settled: true,
            account_id: 'c2000000-0000-4000-8000-000000000003',
            category_id: 'd3000000-0000-4000-8000-000000000002',
            custom_dates: false,
            recurring_template_id: '90000000-0000-4000-8000-000000000001',
            custom_amount: false,
            installment_plan_id: null,
          },
          {
            item_kind: 'payable',
            item_id: 'a1000000-0000-4000-8000-000000000003',
            label: 'Mãe',
            type: 'expense',
            due_date: null,
            amount_cents: 3000,
            pending_cents: 3000,
            is_settled: false,
            owed_cents: 0,
            settled_cents: 3000,
            agreed_cents: null,
            carried_in_cents: 0,
            forecast_in_cents: 0,
          },
        ],
        incomes: [
          {
            item_kind: 'transaction',
            item_id: '70000000-0000-4000-8000-000000000020',
            label: 'Salário',
            type: 'income',
            due_date: '2026-12-05',
            amount_cents: 900000,
            pending_cents: 0,
            is_settled: true,
            account_id: 'c2000000-0000-4000-8000-000000000003',
            category_id: 'd3000000-0000-4000-8000-000000000013',
            custom_dates: false,
            recurring_template_id: '90000000-0000-4000-8000-000000000001',
            custom_amount: false,
            installment_plan_id: null,
          },
          {
            item_kind: 'receivable',
            item_id: 'a1000000-0000-4000-8000-000000000002',
            label: 'Parceira',
            type: 'income',
            due_date: null,
            amount_cents: 48210,
            pending_cents: 48210,
            is_settled: false,
            owed_cents: 68210,
            settled_cents: 20000,
            agreed_cents: null,
            carried_in_cents: 0,
            forecast_in_cents: 0,
          },
        ],
      },
    ],
  });

export type CycleChecklistBody = z.output<typeof CycleChecklist>;

/** Query de `GET {ws}/cycles/{id}/category-totals` (BE-060). */
export const CategoryTotalsQuery = z.strictObject({
  group_by: z
    .enum(['category', 'parent'], { error: () => "must be one of 'category', 'parent'" })
    .default('category')
    .describe(
      '`category` (padrão): uma linha por categoria. `parent`: subcategorias somam na ' +
        'categoria-pai (Gasolina e Uber viram Transporte).',
    ),
  share: z
    .enum(['total', 'mine'], { error: () => "must be one of 'total', 'mine'" })
    .default('total')
    .describe(
      '`total` (padrão): o valor cheio. `mine`: só a minha parte. Escolhe o valor usado em ' +
        '`total_cents`, `percent` e na ordenação.',
    ),
});

export type CategoryTotalsQueryInput = z.output<typeof CategoryTotalsQuery>;

/** Linha de `GET {ws}/cycles/{id}/category-totals` (BE-060). */
export const CategoryTotal = z
  .object({
    category_id: uuid.nullable().describe('A categoria; `null` para lançamentos sem categoria.'),
    code: z.string().nullable(),
    name: z.string().describe('Nome da categoria, ou "Sem categoria".'),
    color: z.string().nullable().describe('Cor `#RRGGBB`; subcategoria sem cor herda a do pai.'),
    amount_cents: z.number().int().describe('Valor cheio das despesas, em centavos.'),
    my_amount_cents: z.number().int().describe('A minha parte das despesas, em centavos.'),
    percent: z
      .number()
      .describe('Valor (do `share` escolhido) ÷ `total_cents`, com 3 casas. 0 se o total é 0.'),
  })
  .meta({ id: 'CategoryTotal', description: 'Total de despesas de uma categoria no ciclo.' });

/** Do total por categoria ao total de despesas do resumo (BE-191). */
export const ExpenseReconciliation = z
  .object({
    expenses_cents: z
      .number()
      .int()
      .describe('Despesas lançadas no ciclo pelo valor cheio, qualquer que seja o `share`.'),
    people_cents: z
      .number()
      .int()
      .describe(
        'Diferença entre o que há a pagar às pessoas e as despesas lançadas com elas ou pagas por ' +
          'elas. Negativo quando o que a pessoa me deve abate o que pago a ela; positivo quando, por ' +
          'exemplo, o saldo veio de um ciclo anterior.',
      ),
    statement_carried_in_cents: z
      .number()
      .int()
      .describe('Resto de fatura que veio de um ciclo anterior.'),
    statement_adjustments_cents: z
      .number()
      .int()
      .describe('Valor real menos lançamentos, nas faturas fechadas do ciclo (BE-197).'),
    goal_contributions_cents: z.number().int().describe('Aportes do ciclo nas reservas.'),
    budget_reserved_cents: z.number().int().describe('O que falta gastar dos orçamentos abertos.'),
    total_expense_cents: z
      .number()
      .int()
      .describe('O `total_expense_cents` do resumo do ciclo: a soma dos campos acima.'),
  })
  .meta({
    id: 'ExpenseReconciliation',
    description:
      'As parcelas, com sinal, que levam do total por categoria ao total de despesas do resumo: ' +
      '`expenses + people + statement_carried_in + statement_adjustments + ' +
      'goal_contributions + budget_reserved = total_expense`.',
  });

/** Resposta de `GET {ws}/cycles/{id}/category-totals` (BE-060). */
export const CategoryTotals = z
  .object({
    share: z.enum(['total', 'mine']),
    items: z
      .array(CategoryTotal)
      .describe('Por valor (do `share` escolhido), do maior para o menor.'),
    total_cents: z.number().int().describe('Soma dos valores do `share` escolhido.'),
    positive_balance_cents: z
      .number()
      .int()
      .describe(
        'A fatia "Saldo positivo" da pizza: `max(projected_balance_cents, 0)` do resumo. Não é ' +
          'categoria e não entra em `total_cents`.',
      ),
    budget_reserved_cents: z
      .number()
      .int()
      .describe(
        'O que falta gastar dos orçamentos abertos, o mesmo do resumo. Os itens são só gastos ' +
          'reais, então não entra em `total_cents`.',
      ),
    reconciliation: ExpenseReconciliation.describe(
      'A conta entre o total por categoria e o total de despesas do resumo. Não muda com `share` ' +
        'nem com `group_by`.',
    ),
  })
  .meta({
    id: 'CategoryTotals',
    description:
      'Totais de despesas por categoria do ciclo, para a tabela e a pizza. Lançamentos de todas ' +
      'as contas entram; receitas não.',
    examples: [
      {
        share: 'total',
        items: [
          {
            category_id: 'd3000000-0000-4000-8000-000000000007',
            code: 'CF',
            name: 'Comer fora',
            color: '#E06666',
            amount_cents: 182000,
            my_amount_cents: 121000,
            percent: 0.231,
          },
          {
            category_id: 'd3000000-0000-4000-8000-000000000008',
            code: 'AM',
            name: 'Mercado',
            color: '#C27BA0',
            amount_cents: 150000,
            my_amount_cents: 90000,
            percent: 0.19,
          },
          {
            category_id: null,
            code: null,
            name: 'Sem categoria',
            color: null,
            amount_cents: 1200,
            my_amount_cents: 1200,
            percent: 0.002,
          },
        ],
        total_cents: 788000,
        positive_balance_cents: 270000,
        budget_reserved_cents: 8000,
        reconciliation: {
          expenses_cents: 788000,
          people_cents: -12000,
          statement_carried_in_cents: 0,
          statement_adjustments_cents: 0,
          goal_contributions_cents: 25000,
          budget_reserved_cents: 8000,
          total_expense_cents: 809000,
        },
      },
    ],
  });

export type CategoryTotalsBody = z.output<typeof CategoryTotals>;

/** Fatura de um cartão num ciclo (BE-061; também a resposta de BE-062/BE-063). */
export const Statement = z
  .object({
    id: uuid,
    account_id: uuid.describe('O cartão.'),
    account_name: z.string().describe('Nome do cartão.'),
    closing_date: date
      .nullable()
      .describe('Fechamento previsto; `null` se o cartão não tem dia de fechamento.'),
    due_date: date.nullable().describe('Vencimento da fatura, dentro do ciclo.'),
    custom_dates: z
      .boolean()
      .describe('As datas foram ajustadas à mão neste ciclo: nenhum recálculo mexe nelas.'),
    amount_cents: z
      .number()
      .int()
      .describe(
        'Valor da fatura: o cobrado pelo banco, se ela foi fechada; senão, `projected_cents`.',
      ),
    transactions_count: z.number().int().describe('Quantidade de lançamentos somados.'),
    settled_at: z.iso
      .datetime({ offset: true })
      .nullable()
      .describe('Quando o último pagamento foi registrado ("pg"); `null` se não há.'),
    settled_amount_cents: z
      .number()
      .int()
      .nullable()
      .describe('Total já pago; `null` se não há pagamento registrado.'),
    pending_cents: z
      .number()
      .int()
      .describe(
        'O que falta pagar: valor − pago, nunca menor que 0. Sem pagamento, o valor da fatura.',
      ),
    status: StatementStatus,
    ...statementCarryFields,
    ...statementCloseFields,
  })
  .meta({
    id: 'Statement',
    description: 'Fatura de um cartão num ciclo, com valor e situação.',
    examples: [
      {
        id: '60000000-0000-4000-8000-000000000001',
        account_id: 'c2000000-0000-4000-8000-000000000001',
        account_name: 'Inter',
        closing_date: '2027-01-03',
        due_date: '2027-01-10',
        custom_dates: false,
        amount_cents: 412350,
        transactions_count: 38,
        settled_at: null,
        settled_amount_cents: null,
        pending_cents: 412350,
        status: 'open',
        carried_in_cents: 0,
        carried_out_cents: 0,
        closed_on: null,
        projected_cents: 412350,
      },
      {
        id: '60000000-0000-4000-8000-000000000002',
        account_id: 'c2000000-0000-4000-8000-000000000002',
        account_name: 'Nubank',
        closing_date: '2026-12-03',
        due_date: '2026-12-10',
        custom_dates: false,
        amount_cents: 15000,
        transactions_count: 2,
        settled_at: '2026-12-10T12:00:00Z',
        settled_amount_cents: 10000,
        pending_cents: 5000,
        status: 'partial',
        carried_in_cents: 0,
        carried_out_cents: 0,
        closed_on: '2026-12-02',
        projected_cents: 14200,
      },
    ],
  });

export type StatementBody = z.output<typeof Statement>;

/** Resposta de `GET {ws}/cycles/{id}/statements` (BE-061). */
export const StatementList = z
  .object({ items: z.array(Statement).describe('Pela ordem das contas (`sort_order`, nome).') })
  .meta({ id: 'StatementList', description: 'As faturas dos cartões no ciclo.' });

export type StatementListBody = z.output<typeof StatementList>;

/** Corpo (opcional) de `POST {ws}/statements/{id}/settle` (BE-062). */
export const SettleStatementBody = z
  .strictObject({
    settled_amount_cents: z
      .number()
      .int()
      .optional()
      .describe(
        'Total pago, em centavos. Substitui o que já estava registrado, não soma. Padrão: o valor atual da fatura.',
      ),
    settled_at: z.iso
      .datetime({ offset: true })
      .optional()
      .describe('Quando foi paga. Padrão: agora.'),
  })
  .nullish()
  .meta({
    id: 'SettleStatement',
    description: 'Dados do pagamento da fatura. O corpo pode ser omitido.',
    examples: [{}, { settled_amount_cents: 400000, settled_at: '2027-01-10T12:00:00Z' }],
  });

export type SettleStatementInput = z.output<typeof SettleStatementBody>;

/** Corpo de `PATCH {ws}/statements/{id}` (BE-157). */
export const UpdateStatementBody = z
  .strictObject({
    closing_date: date.optional().describe('Fechamento desta fatura.'),
    due_date: date
      .optional()
      .describe('Vencimento desta fatura, depois do fechamento. Pode passar do fim do ciclo.'),
    custom_dates: z
      .literal(false, { error: () => 'must be false' })
      .optional()
      .describe('`false`, sozinho: descarta o ajuste e volta às datas do cartão.'),
  })
  .refine(
    (b) =>
      b.custom_dates === undefined || (b.closing_date === undefined && b.due_date === undefined),
    { path: ['custom_dates'], error: 'must be sent alone' },
  )
  .meta({
    id: 'UpdateStatement',
    description: 'Datas de uma fatura só neste ciclo. Os dias do cartão não mudam.',
    examples: [{ due_date: '2027-01-11' }, { custom_dates: false }],
  });

export type UpdateStatementInput = z.output<typeof UpdateStatementBody>;

/** Corpo de `POST {ws}/statements/{id}/close` (BE-197). */
export const CloseStatementBody = z
  .strictObject({
    closed_on: date.describe('Dia em que a fatura fechou. A compra desse dia é desta fatura.'),
    closed_amount_cents: z
      .number()
      .int()
      .describe(
        'Total cobrado pelo banco, em centavos, já com o resto da fatura anterior. Pode ser zero, ou ' +
          'negativo se só há estornos.',
      ),
    move_transaction_ids: z
      .array(uuid)
      .max(500)
      .default([])
      .describe('Compras da prévia que mudam de fatura. As outras ficam onde estão.'),
  })
  .meta({
    id: 'CloseStatement',
    description: 'A data e o valor reais do fechamento da fatura.',
    examples: [
      {
        closed_on: '2027-01-03',
        closed_amount_cents: 115000,
        move_transaction_ids: ['b1000000-0000-4000-8000-000000000001'],
      },
    ],
  });

export type CloseStatementInput = z.output<typeof CloseStatementBody>;

/** Query de `GET {ws}/statements/{id}/close-preview` (BE-197). */
export const ClosePreviewQuery = z.strictObject({
  closed_on: date.describe('Dia em que a fatura fechou.'),
});

const MisplacedPurchase = z
  .object({
    id: uuid,
    description: z.string(),
    occurred_on: date,
    amount_cents: z.number().int(),
    can_move: z
      .boolean()
      .describe('`false`: não há ciclo seguinte aberto a mudanças, e a compra fica onde está.'),
  })
  .meta({ id: 'MisplacedPurchase', description: 'Compra do lado errado do fechamento.' });

/** Resposta de `GET {ws}/statements/{id}/close-preview` (BE-197). */
export const StatementClosePreview = z
  .object({
    projected_cents: z.number().int().describe('Soma dos lançamentos hoje, com o resto anterior.'),
    projected_after_move_cents: z
      .number()
      .int()
      .describe('A mesma soma depois de mover todas as compras com `can_move`.'),
    next_cycle: z
      .object({ id: uuid, label: z.string() })
      .nullable()
      .describe('Ciclo do mês seguinte; `null` se não existe.'),
    leaving: z
      .array(MisplacedPurchase)
      .describe('Feitas depois do fechamento: são da próxima fatura.'),
    entering: z
      .array(MisplacedPurchase)
      .describe('Feitas até o fechamento, mas lançadas na próxima: são desta fatura.'),
  })
  .meta({
    id: 'StatementClosePreview',
    description: 'O que mudaria ao fechar a fatura numa data. Nada é gravado.',
    examples: [
      {
        projected_cents: 120000,
        projected_after_move_cents: 112000,
        next_cycle: { id: 'e4000000-0000-4000-8000-000000000002', label: 'jan-27-fev-27' },
        leaving: [
          {
            id: 'b1000000-0000-4000-8000-000000000001',
            description: 'Mercado',
            occurred_on: '2027-01-04',
            amount_cents: 8000,
            can_move: true,
          },
        ],
        entering: [],
      },
    ],
  });

export type StatementClosePreviewBody = z.output<typeof StatementClosePreview>;

/**
 * De onde vem o saldo de uma pessoa num ciclo (BE-115), igual em `people-balances` e no extrato.
 * `owed − i_owe − settled + carried_in − carried_out = balance`.
 */
export const personCycleFields = {
  owed_cents: z
    .number()
    .int()
    .describe('O que ela me paga: as partes dela no que eu paguei e as receitas com ela.'),
  i_owe_cents: z
    .number()
    .int()
    .describe(
      'O que eu pago a ela: a minha parte no que ela pagou e as despesas com ela fora do cartão.',
    ),
  settled_cents: z.number().int().describe('O que já foi acertado: `received − paid`.'),
  received_cents: z
    .number()
    .int()
    .describe('O que ela já me pagou: acertos e receitas com ela marcadas como recebidas.'),
  paid_cents: z
    .number()
    .int()
    .describe('O que eu já paguei a ela: acertos e despesas com ela marcadas como pagas.'),
  carried_in_cents: z
    .number()
    .int()
    .describe('Saldo que veio de ciclos já fechados. Negativo: dívida minha com ela.'),
  carried_out_cents: z
    .number()
    .int()
    .describe('Saldo que passou para um ciclo seguinte quando este fechou.'),
  balance_cents: z
    .number()
    .int()
    .describe(
      'Saldo do ciclo: `owed − i_owe − settled + carried_in − carried_out`. Positivo: ela me deve.',
    ),
  agreed_cents: z
    .number()
    .int()
    .nullable()
    .describe('Quanto ela combinou pagar no ciclo; `null` sem combinado.'),
  forecast_in_cents: z
    .number()
    .int()
    .describe(
      'Previsto do ciclo anterior ainda não fechado: o que passa do combinado lá, inclusive o ' +
        'que já tinha chegado previsto nele. Não está em `balance_cents`, porque ainda pode mudar.',
    ),
  deferred_cents: z
    .number()
    .int()
    .describe(
      'O que passa do combinado e fica previsto no próximo ciclo. Não foi recebido; 0 sem combinado.',
    ),
  pending_cents: z
    .number()
    .int()
    .describe(
      'O que se espera receber dela no ciclo, com a previsão e o combinado, como no checklist. ' +
        'Negativo: o que eu devo pagar a ela.',
    ),
};

/** Resposta de `GET {ws}/cycles/{id}/people-balances` (BE-104). */
export const CyclePeopleBalances = z
  .object({
    items: z
      .array(
        z.object({
          person_id: uuid,
          name: z.string(),
          ...personCycleFields,
          previous_balance_cents: z
            .number()
            .int()
            .describe(
              'Soma dos saldos dela nos ciclos com `reference_month` anterior. O que já passou ' +
                'para frente não conta; o que está em `forecast_in_cents` ainda conta, então não ' +
                'some os dois.',
            ),
        }),
      )
      .describe(
        'Pessoas com movimento ou previsão no ciclo, ou com saldo anterior (arquivadas também; "eu" ' +
          'nunca), por `balance_cents + previous_balance_cents` decrescente e nome.',
      ),
  })
  .meta({
    id: 'CyclePeopleBalances',
    description: 'Quanto cada pessoa me deve neste ciclo e o que ficou de ciclos anteriores.',
    examples: [
      {
        items: [
          {
            person_id: 'a1000000-0000-4000-8000-000000000002',
            name: 'Parceira',
            owed_cents: 68210,
            i_owe_cents: 0,
            settled_cents: 20000,
            received_cents: 20000,
            paid_cents: 0,
            carried_in_cents: 0,
            carried_out_cents: 0,
            balance_cents: 48210,
            agreed_cents: null,
            forecast_in_cents: 0,
            deferred_cents: 0,
            pending_cents: 48210,
            previous_balance_cents: 50000,
          },
          {
            person_id: 'a1000000-0000-4000-8000-000000000003',
            name: 'Mãe',
            owed_cents: 31540,
            i_owe_cents: 0,
            settled_cents: 0,
            received_cents: 0,
            paid_cents: 0,
            carried_in_cents: 0,
            carried_out_cents: 0,
            balance_cents: 31540,
            agreed_cents: null,
            forecast_in_cents: 0,
            deferred_cents: 0,
            pending_cents: 31540,
            previous_balance_cents: 0,
          },
        ],
      },
    ],
  });

export type CyclePeopleBalancesBody = z.output<typeof CyclePeopleBalances>;

/** Parâmetros de `{ws}/cycles/{id}/people/{personId}/agreement` (BE-114). */
export const AgreementParams = WsIdParams.extend({ personId: uuid });

/** Corpo de `PUT {ws}/cycles/{id}/people/{personId}/agreement` (BE-114). */
export const PutAgreementBody = z
  .strictObject({
    amount_cents: centsInput
      .nonnegative('must be greater than or equal to 0')
      .describe('Quanto a pessoa vai pagar neste ciclo, no total. 0: este mês ela não paga nada.'),
  })
  .meta({
    id: 'PutAgreement',
    description: 'Valor combinado com a pessoa no ciclo.',
    examples: [{ amount_cents: 140000 }],
  });

export type PutAgreementInput = z.output<typeof PutAgreementBody>;

/** Resposta de `PUT {ws}/cycles/{id}/people/{personId}/agreement` (BE-114). */
export const Agreement = z
  .object({
    person_id: uuid,
    cycle_id: uuid,
    agreed_cents: z.number().int().describe('O combinado para o ciclo.'),
    balance_cents: z.number().int().describe('Saldo real da pessoa no ciclo, sem a previsão.'),
    forecast_in_cents: z
      .number()
      .int()
      .describe('Previsto do ciclo anterior ainda não fechado, que também conta no pendente.'),
    pending_cents: z
      .number()
      .int()
      .describe(
        'O que ainda conta no ciclo: combinado − já recebido, de 0 até o saldo com a previsão. ' +
          'Negativo: eu devo a ela, e o combinado não tem efeito.',
      ),
    deferred_cents: z
      .number()
      .int()
      .describe(
        'Quanto passa do combinado, contando o previsto que veio de antes, e fica previsto no ' +
          'próximo ciclo não fechado (se houver).',
      ),
  })
  .meta({
    id: 'Agreement',
    description: 'O combinado com a pessoa e como fica o ciclo.',
    examples: [
      {
        person_id: 'a1000000-0000-4000-8000-000000000002',
        cycle_id: 'e4000000-0000-4000-8000-000000000001',
        agreed_cents: 140000,
        balance_cents: 230000,
        forecast_in_cents: 0,
        pending_cents: 140000,
        deferred_cents: 90000,
      },
    ],
  });

export type AgreementBody = z.output<typeof Agreement>;

const count = (what: string) => z.number().int().nonnegative().describe(what);

/** Resposta de `GET {ws}/cycles/{id}/deletion-preview` (BE-179). */
export const CycleDeletionPreview = z
  .object({
    manual_transactions_count: count(
      'Lançamentos feitos à mão, isto é, que não vieram de recorrente nem de parcelamento.',
    ),
    manual_expense_cents: z.number().int().describe('Soma das despesas feitas à mão.'),
    manual_income_cents: z.number().int().describe('Soma das receitas feitas à mão.'),
    settled_count: count(
      'Recorrentes, parcelas e faturas marcados como pagos. Os feitos à mão não contam aqui.',
    ),
    settlements_count: count('Acertos com pessoas registrados no ciclo.'),
    goal_movements_count: count('Aportes e retiradas de reservas feitos no ciclo.'),
    adjustments_count: count(
      'Ajustes que valem só neste ciclo: combinados com pessoas, orçamentos próprios ou encerrados ' +
        'e datas ou valores mudados.',
    ),
  })
  .meta({
    id: 'CycleDeletionPreview',
    description:
      'O que o usuário fez no ciclo e que não volta se ele for excluído. Tudo 0: só há itens ' +
      'automáticos, gerados de novo se o ciclo for recriado.',
    examples: [
      {
        manual_transactions_count: 3,
        manual_expense_cents: 45000,
        manual_income_cents: 0,
        settled_count: 1,
        settlements_count: 0,
        goal_movements_count: 0,
        adjustments_count: 2,
      },
    ],
  });

export type CycleDeletionPreviewBody = z.output<typeof CycleDeletionPreview>;

/** Query de `GET {ws}/due-items` (BE-202). */
export const DueItemsQuery = z.strictObject({
  until: date.optional().describe('Último vencimento da lista. Padrão: hoje, no fuso da pessoa.'),
});

/** Resposta de `GET {ws}/due-items` (BE-202). */
export const DueItems = z
  .object({
    today: date.describe('Hoje, no fuso da pessoa.'),
    until: date,
    overdue_count: z.number().int().describe('Quantos venceram antes de hoje.'),
    today_count: z.number().int().describe('Quantos vencem hoje.'),
    items: z.array(
      z.object({
        cycle_id: uuid,
        item_kind: z
          .enum(['statement', 'transaction', 'receivable', 'payable'])
          .describe(
            '`statement` (fatura), `transaction` (lançamento fora do cartão), `receivable` ou ' +
              '`payable` (saldo com uma pessoa).',
          ),
        item_id: uuid.describe('Id da fatura, do lançamento ou da pessoa, conforme `item_kind`.'),
        label: checklistBase.label,
        type: checklistBase.type,
        due_date: date,
        pending_cents: pendingCents,
      }),
    ),
  })
  .meta({
    id: 'DueItems',
    description: 'O que falta pagar ou receber, por vencimento.',
    examples: [
      {
        today: '2026-12-27',
        until: '2026-12-28',
        overdue_count: 0,
        today_count: 1,
        items: [
          {
            cycle_id: '0b2f6a0e-4d53-4c43-9f0f-6a5c1d6f3b10',
            item_kind: 'transaction',
            item_id: '5a4f7c52-63a8-4b0c-8a4e-0f1f7f0f9d21',
            label: 'Aluguel',
            type: 'expense',
            due_date: '2026-12-27',
            pending_cents: 120000,
          },
        ],
      },
    ],
  });

export type DueItemsBody = z.output<typeof DueItems>;
