// Schemas Zod de entrada e saída: fonte única para validação, tipos e OpenAPI.
//
// Objetos estritos: o que não está aqui não sai, mesmo que o banco passe a devolver (BE-183). Campo novo
// só depois de conferir a lista do que esta pessoa nunca vê, no README.
import { z } from 'zod';
import { date, month, uuid } from '../../lib/schemas.js';
import { CycleStatus } from '../cycles/schemas.js';
import { MovementKindSchema } from '../prepaid/schemas.js';

const int = z.number().int();

const debtFields = {
  person_id: uuid.describe('O cadastro ligado a você. Use em `GET /v1/debts/{personId}`.'),
  owner_name: z.string().describe('Com quem é a conta.'),
  workspace_name: z.string(),
  total_balance_cents: int.describe(
    'Saldo de todos os ciclos. Positivo: você deve. Negativo: devem a você.',
  ),
};

const pending = int.describe(
  'O que se espera que você pague no ciclo, com o que veio previsto e o combinado. Negativo: devem a você.',
);

const DEBT = {
  person_id: 'a1000000-0000-4000-8000-000000000003',
  owner_name: 'Ana',
  workspace_name: 'Minhas finanças',
  total_balance_cents: 140000,
};

const Debt = z
  .strictObject({
    ...debtFields,
    current_cycle: z
      .strictObject({
        cycle_id: uuid,
        label: z.string(),
        balance_cents: int,
        pending_cents: pending,
      })
      .nullable()
      .describe('O ciclo aberto, com o saldo só dele. `null` se não há ciclo aberto.'),
  })
  .meta({ id: 'Debt', description: 'O que há entre você e o dono de um espaço.' });
export type DebtBody = z.output<typeof Debt>;

/** Resposta de `GET /v1/debts` (BE-183). */
export const DebtList = z
  .strictObject({ items: z.array(Debt).describe('Uma por espaço, por nome.') })
  .meta({
    id: 'DebtList',
    examples: [
      {
        items: [
          {
            ...DEBT,
            current_cycle: {
              cycle_id: 'e4000000-0000-4000-8000-000000000001',
              label: 'dez-26-jan-27',
              balance_cents: 90000,
              pending_cents: 40000,
            },
          },
        ],
      },
    ],
  });

export const DebtParams = z.strictObject({ personId: uuid });
export const DebtQuery = z.strictObject({
  cycle_id: uuid.optional().describe('Devolve também os itens deste ciclo (`items`).'),
});

const DebtCycle = z.strictObject({
  cycle_id: uuid,
  label: z.string(),
  reference_month: month,
  status: CycleStatus,
  owed_cents: int.describe('O que coube a você no ciclo.'),
  owed_to_me_cents: int.describe('O que coube ao dono no que você pagou, e o que ele paga a você.'),
  paid_cents: int.describe('O que você já pagou.'),
  received_cents: int.describe('O que já pagaram a você.'),
  carried_in_cents: int.describe('Veio de ciclos anteriores.'),
  carried_out_cents: int.describe('Passou para um ciclo seguinte.'),
  balance_cents: int.describe(
    '`owed − owed_to_me − paid + received + carried_in − carried_out`. Positivo: você deve.',
  ),
  agreed_cents: int
    .nullable()
    .describe('Quanto você combinou pagar no ciclo; `null` sem combinado.'),
  forecast_in_cents: int.describe(
    'Previsto do ciclo anterior ainda não fechado: o que passou do combinado lá. Não está em ' +
      '`balance_cents`, porque ainda pode mudar.',
  ),
  deferred_cents: int.describe(
    'O que passa do combinado e fica previsto para o próximo ciclo; 0 sem combinado.',
  ),
  pending_cents: pending,
});
export type DebtCycleBody = z.output<typeof DebtCycle>;

const DebtItem = z.strictObject({
  kind: z
    .enum(['carried_in', 'share', 'paid_by_me', 'charge', 'credit', 'payment', 'carried_out'])
    .describe(
      '`share`: a sua parte numa compra. `paid_by_me`: compra que você pagou, pela parte do dono. ' +
        '`charge`: algo que você paga a ele. `credit`: algo que ele paga a você. `payment`: pagamento ' +
        'entre vocês. `carried_in` e `carried_out`: saldo que veio de outro ciclo ou passou para ele.',
    ),
  occurred_on: date.nullable().describe('`null` no saldo que veio ou passou.'),
  description: z
    .string()
    .nullable()
    .describe('No saldo que veio ou passou, o nome do outro ciclo. `null` em `payment`.'),
  amount_cents: int.describe(
    'Só a sua parte, com o efeito no saldo: positivo aumenta o que você deve, negativo diminui.',
  ),
  is_paid: z
    .boolean()
    .describe(
      '`charge` ou `credit` já pago: não conta mais no saldo. `payment` vem sempre `true`.',
    ),
  installment_number: int.nullable().describe('Número da parcela; `null` quando não é prestação.'),
  installments_count: int.nullable(),
  is_recurring: z
    .boolean()
    .describe('Se veio de um recorrente. `false` em pagamento e em saldo que veio ou passou.'),
});
export type DebtItemBody = z.output<typeof DebtItem>;

/** Resposta de `GET /v1/debts/{personId}` (BE-183). */
export const DebtDetail = z
  .strictObject({
    ...debtFields,
    cycles: z
      .array(DebtCycle)
      .describe(
        'Os ciclos com algo seu, ou com o que passou do combinado antes, do mais recente ao mais antigo.',
      ),
    items: z.array(DebtItem).optional().describe('Só com `cycle_id`, por data.'),
  })
  .meta({
    id: 'DebtDetail',
    description: 'O que você deve a uma pessoa, ciclo a ciclo.',
    examples: [
      {
        ...DEBT,
        cycles: [
          {
            cycle_id: 'e4000000-0000-4000-8000-000000000001',
            label: 'dez-26-jan-27',
            reference_month: '2026-12-01',
            status: 'open',
            owed_cents: 110000,
            owed_to_me_cents: 0,
            paid_cents: 20000,
            received_cents: 0,
            carried_in_cents: 50000,
            carried_out_cents: 0,
            balance_cents: 140000,
            agreed_cents: 60000,
            forecast_in_cents: 0,
            deferred_cents: 100000,
            pending_cents: 40000,
          },
        ],
        items: [
          {
            kind: 'share',
            occurred_on: '2026-12-12',
            description: 'Geladeira',
            amount_cents: 110000,
            is_paid: false,
            installment_number: 3,
            installments_count: 12,
            is_recurring: false,
          },
        ],
      },
    ],
  });
export type DebtDetailBody = z.output<typeof DebtDetail>;

export const SharedCardParams = DebtParams.extend({ cardId: uuid });

const SHARED_CARD = {
  id: '93000000-0000-4000-8000-000000000001',
  name: 'Refeição',
  color: '#6AA84F',
  balance_cents: 42000,
  next_topup_on: '2027-01-01',
  overdue_topup_on: null,
  per_day_cents: 8400,
  show_movements: false,
};

/** Resposta de `GET /v1/debts/{personId}/prepaid-cards` (BE-205). */
export const SharedPrepaidCardList = z
  .strictObject({
    items: z
      .array(
        z.strictObject({
          id: uuid,
          name: z.string(),
          color: z.string().nullable(),
          balance_cents: int.describe('Saldo de hoje. Pode ser negativo.'),
          next_topup_on: date.nullable().describe('Próxima recarga prevista.'),
          overdue_topup_on: date
            .nullable()
            .describe('A recarga que já devia ter caído e não foi registrada.'),
          per_day_cents: int
            .nullable()
            .describe('Quanto dá por dia até a véspera da próxima recarga.'),
          show_movements: z.boolean().describe('Se você também vê cada gasto e recarga.'),
        }),
      )
      .describe('Por nome. Não entram em nenhum saldo de "O que devo".'),
  })
  .meta({
    id: 'SharedPrepaidCardList',
    description: 'Cartões pré-pagos que o dono do espaço compartilhou com você.',
    examples: [{ items: [SHARED_CARD] }],
  });
export type SharedCardListBody = z.output<typeof SharedPrepaidCardList>;

/** Resposta de `GET /v1/debts/{personId}/prepaid-cards/{cardId}/movements` (BE-205). */
export const SharedPrepaidMovementList = z
  .strictObject({
    items: z
      .array(
        z.strictObject({
          id: uuid,
          kind: MovementKindSchema,
          amount_cents: int.describe('Com sinal: positivo entra, negativo sai.'),
          occurred_on: date,
          description: z.string().nullable(),
        }),
      )
      .describe('Do mais recente para o mais antigo.'),
    next_cursor: z.string().nullable().describe('Cursor da próxima página; `null` na última.'),
  })
  .meta({
    id: 'SharedPrepaidMovementList',
    description: 'Uma página dos movimentos de um cartão compartilhado com você.',
    examples: [
      {
        items: [
          {
            id: '94000000-0000-4000-8000-000000000001',
            kind: 'spend',
            amount_cents: -8000,
            occurred_on: '2026-12-27',
            description: 'Padaria',
          },
        ],
        next_cursor: null,
      },
    ],
  });
export type SharedMovementListBody = z.output<typeof SharedPrepaidMovementList>;
