// Schemas Zod de entrada e saída: fonte única para validação, tipos e OpenAPI.
import { z } from 'zod';
import { cents, date, uuid } from '../../lib/schemas.js';

const int = z.number().int();

/** Objeto Acerto (BE-100 a BE-102). */
export const Settlement = z
  .object({
    id: uuid,
    person_id: uuid,
    person_name: z.string(),
    cycle_id: uuid.describe('Ciclo ao qual o acerto se refere.'),
    account_id: uuid.nullable().describe('Onde o dinheiro entrou ou saiu.'),
    amount_cents: int.describe('Positivo: a pessoa me pagou. Negativo: eu paguei a ela.'),
    settled_on: date,
    notes: z.string().nullable(),
    created_at: z.iso.datetime({ offset: true }),
  })
  .meta({
    id: 'Settlement',
    description: 'Acerto: dinheiro que a pessoa me passou (+) ou que eu passei a ela (−).',
    examples: [
      {
        id: '50000000-0000-4000-8000-000000000001',
        person_id: 'a1000000-0000-4000-8000-000000000002',
        person_name: 'Parceira',
        cycle_id: 'e4000000-0000-4000-8000-000000000001',
        account_id: 'c2000000-0000-4000-8000-000000000003',
        amount_cents: 20000,
        settled_on: '2026-12-14',
        notes: 'Pix',
        created_at: '2026-12-14T18:00:00Z',
      },
    ],
  });

export type SettlementBody = z.output<typeof Settlement>;

/** Corpo de `POST {ws}/settlements` (BE-101). */
export const CreateSettlementBody = z
  .strictObject({
    id: uuid.optional().describe('Gerado pelo cliente (opcional). Repetido dá `409 DUPLICATE_ID`.'),
    person_id: uuid.describe('Pessoa ativa, que não seja "eu".'),
    cycle_id: uuid.describe(
      'Ciclo ao qual o acerto se refere (pode ser anterior ao atual). Fechado dá `409`.',
    ),
    amount_cents: cents
      .refine((v) => v !== 0, 'must not be 0')
      .optional()
      .describe(
        'Valor, diferente de 0. Positivo: a pessoa me pagou; negativo: eu paguei a ela. Mande ' +
          'este ou `settle_balance`.',
      ),
    settle_balance: z
      .literal(true, { error: () => 'must be true' })
      .optional()
      .describe(
        '`true`: usa o saldo atual da pessoa no ciclo como valor ("marcar recebido" do ' +
          'checklist). É o saldo inteiro, mesmo com valor combinado: para receber só o combinado, ' +
          'mande `amount_cents`. Saldo 0 dá `422 nothing_to_settle`.',
      ),
    settled_on: date.optional().describe('Padrão: hoje, no fuso do usuário.'),
    account_id: uuid.nullable().optional().describe('Conta ativa onde o dinheiro entrou ou saiu.'),
    notes: z
      .string({ error: () => 'must be a string' })
      .max(500, 'must be at most 500 characters')
      .nullable()
      .optional(),
  })
  .superRefine((s, ctx) => {
    if ((s.amount_cents !== undefined) === (s.settle_balance !== undefined)) {
      ctx.addIssue({
        code: 'custom',
        path: ['amount_cents'],
        message: 'send amount_cents or settle_balance',
      });
    }
  })
  .meta({
    examples: [
      {
        person_id: 'a1000000-0000-4000-8000-000000000002',
        cycle_id: 'e4000000-0000-4000-8000-000000000001',
        amount_cents: 20000,
        notes: 'Pix',
      },
      {
        person_id: 'a1000000-0000-4000-8000-000000000002',
        cycle_id: 'e4000000-0000-4000-8000-000000000001',
        settle_balance: true,
      },
    ],
  });

export type CreateSettlementInput = z.output<typeof CreateSettlementBody>;

/** Resposta de `POST {ws}/settlements` (BE-101). */
export const CreateSettlementResult = z
  .object({
    settlement: Settlement,
    balance_after_cents: int.describe(
      'Saldo da pessoa no ciclo depois do acerto. Negativo: ela pagou a mais e ficou com crédito.',
    ),
  })
  .meta({
    id: 'CreateSettlementResult',
    description: 'O acerto criado e o saldo da pessoa no ciclo depois dele.',
  });

export type CreateSettlementResultBody = z.output<typeof CreateSettlementResult>;

/** Query de `GET {ws}/settlements` (BE-100). */
export const ListSettlementsQuery = z.strictObject({
  person_id: uuid.optional().describe('Só os acertos desta pessoa.'),
  cycle_id: uuid.optional().describe('Só os acertos deste ciclo.'),
  limit: z.coerce
    .number({ error: () => 'must be an integer between 1 and 500' })
    .int('must be an integer between 1 and 500')
    .min(1, 'must be an integer between 1 and 500')
    .max(500, 'must be an integer between 1 and 500')
    .default(100)
    .describe('Itens por página. Padrão 100, máximo 500.'),
  cursor: z.string().optional().describe('O `next_cursor` da página anterior.'),
});

export type ListSettlementsInput = z.output<typeof ListSettlementsQuery>;

/** Resposta de `GET {ws}/settlements` (BE-100). */
export const SettlementList = z
  .object({
    items: z.array(Settlement).describe('Do mais recente para o mais antigo (`settled_on`).'),
    next_cursor: z.string().nullable().describe('Cursor da próxima página; `null` na última.'),
  })
  .meta({
    id: 'SettlementList',
    description: 'Uma página do histórico de acertos.',
    examples: [{ items: [], next_cursor: null }],
  });

export type SettlementListBody = z.output<typeof SettlementList>;
