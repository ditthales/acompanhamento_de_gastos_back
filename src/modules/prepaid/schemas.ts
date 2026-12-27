// Schemas Zod de entrada e saída: fonte única para validação, tipos e OpenAPI.
import { z } from 'zod';
import {
  boolQuery,
  cents,
  color,
  date,
  positiveCents,
  uuid,
  WsIdParams,
} from '../../lib/schemas.js';

const int = z.number().int();

const cardExample = {
  id: '93000000-0000-4000-8000-000000000001',
  name: 'Refeição',
  color: '#6AA84F',
  topup_cents: 80000,
  topup_day: 1,
  balance_cents: 42000,
  last_checked_on: '2026-12-27',
  next_topup_on: '2027-01-01',
  overdue_topup_on: null,
  per_day_cents: 8400,
  archived_at: null,
};

/** Cartão pré-pago com o saldo de hoje e a previsão da recarga (BE-204). */
export const PrepaidCard = z
  .object({
    id: uuid,
    name: z.string(),
    color: z.string().nullable(),
    topup_cents: int.nullable().describe('Recarga mensal. `null`: sem recarga cadastrada.'),
    topup_day: int
      .nullable()
      .describe('Dia da recarga, 1 a 31. Em mês mais curto, vale o último dia.'),
    balance_cents: int.describe('Saldo de hoje. Pode ser negativo.'),
    last_checked_on: date
      .nullable()
      .describe('Última vez que o saldo foi informado: na criação ou numa conferência.'),
    next_topup_on: date
      .nullable()
      .describe('Próxima recarga prevista, depois de hoje. `null` sem recarga cadastrada.'),
    overdue_topup_on: date
      .nullable()
      .describe(
        'A recarga prevista que já devia ter caído e não foi registrada. `null`: em dia. ' +
          'Registrar a recarga ou conferir o saldo resolve.',
      ),
    per_day_cents: int
      .nullable()
      .describe(
        'Quanto dá por dia de hoje até a véspera da próxima recarga. `null` sem recarga ' +
          'cadastrada, com recarga atrasada ou sem saldo.',
      ),
    archived_at: z.iso.datetime({ offset: true }).nullable(),
  })
  .meta({
    id: 'PrepaidCard',
    description: 'Cartão pré-pago, só para acompanhar o saldo: não entra nos números do ciclo.',
    examples: [cardExample],
  });

export type CardBody = z.output<typeof PrepaidCard>;

export const PrepaidCardList = z
  .object({ items: z.array(PrepaidCard).describe('Por nome, sem diferenciar maiúsculas.') })
  .meta({
    id: 'PrepaidCardList',
    description: 'Cartões pré-pagos do espaço.',
    examples: [{ items: [cardExample] }],
  });

export type CardListBody = z.output<typeof PrepaidCardList>;

export const ListPrepaidCardsQuery = z.strictObject({
  include_archived: boolQuery.default(false).describe('`true` inclui os arquivados.'),
});

export type ListCardsInput = z.output<typeof ListPrepaidCardsQuery>;

const topupDay = z
  .number({ error: () => 'must be an integer between 1 and 31' })
  .int('must be an integer between 1 and 31')
  .min(1, 'must be an integer between 1 and 31')
  .max(31, 'must be an integer between 1 and 31');

const fields = {
  name: z
    .string({ error: (issue) => (issue.input === undefined ? 'required' : 'must be a string') })
    .trim()
    .min(1, 'must be at least 1 character')
    .max(80, 'must be at most 80 characters')
    .describe('Nome, 1 a 80 caracteres, único entre os ativos (`409 DUPLICATE_NAME`).'),
  color: color.nullable().optional(),
  topup_cents: positiveCents.nullable().optional().describe('Recarga mensal, maior que 0.'),
  topup_day: topupDay.nullable().optional().describe('Dia da recarga, 1 a 31.'),
};

const id = uuid
  .optional()
  .describe('Gerado pelo cliente (opcional). Repetido dá `409 DUPLICATE_ID`.');

/** Corpo de `POST {ws}/prepaid-cards`. */
export const CreatePrepaidCardBody = z
  .strictObject({
    id,
    ...fields,
    balance_cents: cents.default(0).describe('Saldo de hoje. Padrão 0.'),
  })
  .superRefine((c, ctx) => {
    if ((c.topup_cents ?? null) === null && (c.topup_day ?? null) !== null) {
      ctx.addIssue({ code: 'custom', path: ['topup_cents'], message: 'required with topup_day' });
    }
    if ((c.topup_day ?? null) === null && (c.topup_cents ?? null) !== null) {
      ctx.addIssue({ code: 'custom', path: ['topup_day'], message: 'required with topup_cents' });
    }
  })
  .meta({
    id: 'CreatePrepaidCard',
    description: 'Cria um cartão pré-pago com o saldo de hoje.',
    examples: [{ name: 'Refeição', balance_cents: 50000, topup_cents: 80000, topup_day: 1 }],
  });

export type CreateCardInput = z.output<typeof CreatePrepaidCardBody>;

/** Corpo de `PATCH {ws}/prepaid-cards/{id}`. */
export const UpdatePrepaidCardBody = z
  .strictObject({
    ...fields,
    name: fields.name.optional(),
    archived: z
      .literal(false, { error: () => 'must be false (use DELETE to archive)' })
      .optional()
      .describe('`false` restaura o cartão. Arquivar é pelo `DELETE`.'),
  })
  .meta({
    id: 'UpdatePrepaidCard',
    description: 'Edita ou restaura um cartão pré-pago. Só os campos enviados mudam.',
    examples: [{ topup_cents: 90000 }, { topup_cents: null, topup_day: null }, { archived: false }],
  });

export type UpdateCardInput = z.output<typeof UpdatePrepaidCardBody>;

const movementExample = {
  id: '94000000-0000-4000-8000-000000000001',
  card_id: cardExample.id,
  kind: 'spend' as const,
  amount_cents: -8000,
  occurred_on: '2026-12-27',
  description: 'Almoço',
  created_at: '2026-12-27T15:00:00Z',
};

export const MovementKindSchema = z
  .enum(['opening', 'topup', 'spend', 'adjustment'])
  .describe(
    '`opening`: saldo de quando o cartão foi criado. `topup`: recarga. `spend`: gasto. ' +
      '`adjustment`: diferença encontrada numa conferência do saldo, que pode ser 0.',
  );

/** O que entrou ou saiu de um cartão pré-pago (BE-204). */
export const PrepaidMovement = z
  .object({
    id: uuid,
    card_id: uuid,
    kind: MovementKindSchema,
    amount_cents: int.describe('Com sinal: positivo entra, negativo sai.'),
    occurred_on: date,
    description: z.string().nullable(),
    created_at: z.iso.datetime({ offset: true }),
  })
  .meta({
    id: 'PrepaidMovement',
    description: 'Gasto, recarga, ajuste ou saldo de abertura de um cartão pré-pago.',
    examples: [movementExample],
  });

export type MovementBody = z.output<typeof PrepaidMovement>;

const amount = positiveCents.describe('Sempre positivo: o sinal vem do tipo.');
const occurredOn = date.describe('Até hoje, no fuso do usuário (`422 future_date`).');
const description = z
  .string({ error: () => 'must be a string' })
  .trim()
  .max(200, 'must be at most 200 characters')
  .nullable();

/** Corpo de `POST {ws}/prepaid-cards/{id}/movements`. */
export const CreatePrepaidMovementBody = z
  .strictObject({
    id,
    kind: z.enum(['spend', 'topup'], {
      error: (issue) => (issue.input === undefined ? 'required' : 'must be one of: spend, topup'),
    }),
    amount_cents: amount,
    occurred_on: occurredOn.optional().describe('Padrão: hoje. Data futura dá `422 future_date`.'),
    description: description.optional(),
  })
  .meta({
    id: 'CreatePrepaidMovement',
    description: 'Registra um gasto ou uma recarga.',
    examples: [
      { kind: 'spend', amount_cents: 8000, description: 'Almoço' },
      { kind: 'topup', amount_cents: 80000, occurred_on: '2027-01-01' },
    ],
  });

export type CreateMovementInput = z.output<typeof CreatePrepaidMovementBody>;

/** Corpo de `PATCH {ws}/prepaid-movements/{id}`. */
export const UpdatePrepaidMovementBody = z
  .strictObject({
    amount_cents: amount.optional(),
    occurred_on: occurredOn.optional(),
    description: description.optional(),
  })
  .meta({
    id: 'UpdatePrepaidMovement',
    description: 'Corrige um gasto ou uma recarga. Só os campos enviados mudam.',
    examples: [{ amount_cents: 8500 }],
  });

export type UpdateMovementInput = z.output<typeof UpdatePrepaidMovementBody>;

/** Corpo de `PUT {ws}/prepaid-cards/{id}/balance`. */
export const PutPrepaidBalanceBody = z
  .strictObject({ balance_cents: cents.describe('O saldo que o cartão mostra agora.') })
  .meta({
    id: 'PutPrepaidBalance',
    description: 'Confere o saldo do cartão.',
    examples: [{ balance_cents: 42000 }],
  });

/** Resposta de criar ou editar um movimento e de conferir o saldo. */
export const PrepaidMovementResult = z
  .object({ movement: PrepaidMovement, card: PrepaidCard })
  .meta({
    id: 'PrepaidMovementResult',
    description: 'O movimento gravado e o cartão com o saldo novo.',
    examples: [{ movement: movementExample, card: cardExample }],
  });

export type MovementResultBody = z.output<typeof PrepaidMovementResult>;

/** Query de `GET {ws}/prepaid-cards/{id}/movements`. */
export const ListPrepaidMovementsQuery = z.strictObject({
  limit: z.coerce
    .number({ error: () => 'must be an integer between 1 and 500' })
    .int('must be an integer between 1 and 500')
    .min(1, 'must be an integer between 1 and 500')
    .max(500, 'must be an integer between 1 and 500')
    .default(100)
    .describe('Itens por página. Padrão 100, máximo 500.'),
  cursor: z.string().optional().describe('O `next_cursor` da página anterior.'),
});

export type ListMovementsInput = z.output<typeof ListPrepaidMovementsQuery>;

export const PrepaidMovementList = z
  .object({
    items: z.array(PrepaidMovement).describe('Do mais recente para o mais antigo.'),
    next_cursor: z.string().nullable().describe('Cursor da próxima página; `null` na última.'),
  })
  .meta({
    id: 'PrepaidMovementList',
    description: 'Uma página dos movimentos do cartão.',
    examples: [{ items: [movementExample], next_cursor: null }],
  });

export type MovementListBody = z.output<typeof PrepaidMovementList>;

export const PrepaidShareParams = WsIdParams.extend({ personId: uuid });

/** Uma pessoa ligada a um usuário, e se ela vê o cartão (BE-205). */
export const PrepaidCardShare = z
  .object({
    person_id: uuid,
    name: z.string(),
    shared: z.boolean().describe('Se ela vê o cartão junto de "O que devo".'),
    show_movements: z
      .boolean()
      .describe('Se ela vê também cada gasto e recarga. `false` sem compartilhamento.'),
  })
  .meta({
    id: 'PrepaidCardShare',
    description: 'O acesso de uma pessoa a um cartão pré-pago.',
    examples: [
      {
        person_id: 'a1000000-0000-4000-8000-000000000003',
        name: 'Bia',
        shared: true,
        show_movements: false,
      },
    ],
  });

export type CardShareBody = z.output<typeof PrepaidCardShare>;

export const PrepaidCardShareList = z
  .object({
    items: z
      .array(PrepaidCardShare)
      .describe('Todas as pessoas ligadas a um usuário, por nome. Vazia: convide alguém antes.'),
  })
  .meta({ id: 'PrepaidCardShareList', description: 'Quem pode ver o cartão, e quem vê.' });

export type CardShareListBody = z.output<typeof PrepaidCardShareList>;

export const PutPrepaidShareBody = z
  .strictObject({
    show_movements: z
      .boolean({ error: () => 'must be a boolean' })
      .default(false)
      .describe('`true` mostra também data, tipo, descrição e valor de cada movimento.'),
  })
  .meta({
    id: 'PutPrepaidShare',
    description: 'O que a pessoa vê do cartão.',
    examples: [{ show_movements: false }],
  });
