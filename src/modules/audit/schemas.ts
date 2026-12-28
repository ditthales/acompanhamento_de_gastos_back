// Schemas Zod de entrada e saída: fonte única para validação, tipos e OpenAPI.
import { z } from 'zod';
import { date, multi, uuid } from '../../lib/schemas.js';

/** Tabelas com o gatilho do histórico (migrações 040, 043, 052 e 053). Um teste compara a lista com o banco. */
export const AUDITED_TABLES = [
  'transactions',
  'transaction_shares',
  'account_statements',
  'settlements',
  'balance_carryovers',
  'person_cycle_agreements',
  'installment_plans',
  'installment_plan_shares',
  'recurring_templates',
  'recurring_template_shares',
  'cycles',
  'budgets',
  'budget_closures',
  'goals',
  'goal_cycle_plans',
  'goal_movements',
  'workspace_members',
  'prepaid_cards',
  'prepaid_movements',
  'prepaid_card_shares',
] as const;

const Table = z.enum(AUDITED_TABLES, { error: 'must be an audited table' });
const Source = z.enum(['app', 'agent', 'system'], { error: 'must be one of: app, agent, system' });
const Fields = z.record(z.string(), z.unknown());

/** Query de `GET {ws}/audit-log` (BE-170). */
export const ListAuditLogQuery = z.strictObject({
  table: multi(Table)
    .optional()
    .describe('Só alterações nesta tabela. Pode repetir: `?table=goals&table=goal_movements`.'),
  row_id: uuid
    .optional()
    .describe(
      'Só alterações deste item. O `id` de um lançamento, parcelamento ou recorrente traz também as ' +
        'das partes dele.',
    ),
  source: Source.optional().describe('Só o que veio do app, de um agente ou do sistema.'),
  user_id: uuid.optional().describe('Só o que esta pessoa fez, direto ou por um agente dela.'),
  from: date.optional().describe('A partir deste dia, no fuso de quem pede.'),
  to: date.optional().describe('Até este dia, inclusive.'),
  limit: z.coerce
    .number({ error: () => 'must be an integer between 1 and 100' })
    .int('must be an integer between 1 and 100')
    .min(1, 'must be an integer between 1 and 100')
    .max(100, 'must be an integer between 1 and 100')
    .default(30)
    .describe('Eventos por página. Padrão 30, máximo 100.'),
  cursor: z.string().optional().describe('O `next_cursor` da página anterior.'),
});

export type ListAuditLogInput = z.output<typeof ListAuditLogQuery>;

const AuditChange = z
  .object({
    id: z.number().int(),
    table: Table,
    row_id: uuid.describe(
      'O item alterado. Nas tabelas sem `id` próprio, o item a que a linha pertence: o lançamento, o ' +
        'parcelamento ou o recorrente nas partes, a pessoa no combinado, a categoria no orçamento ' +
        'encerrado, a reserva no aporte, o usuário nos membros e o cartão no compartilhamento.',
    ),
    action: z.enum(['INSERT', 'UPDATE', 'DELETE']),
    item: Fields.describe(
      'O que identifica o item, mesmo que não tenha mudado: descrição, nome ou os ids de pessoa, ' +
        'conta, categoria e ciclo. É de quando a alteração foi feita.',
    ),
    before: Fields.nullable().describe(
      'Valores antes: só os campos que mudaram, ou todos os preenchidos num `DELETE`. `null` num ' +
        '`INSERT`.',
    ),
    after: Fields.nullable().describe(
      'Valores depois: só os campos que mudaram, ou todos os preenchidos num `INSERT`. `null` num ' +
        '`DELETE`.',
    ),
  })
  .meta({ id: 'AuditChange', description: 'Uma linha criada, alterada ou apagada.' });

export const AuditEvent = z
  .object({
    at: z.iso.datetime({ offset: true }),
    source: Source,
    user: z
      .object({ id: uuid, name: z.string().nullable() })
      .nullable()
      .describe('Quem fez. `name` é `null` se a conta foi apagada; `user`, se foi o sistema.'),
    agent: z
      .object({ id: uuid, name: z.string().nullable() })
      .nullable()
      .describe('A credencial do agente, com o nome de quando foi usada.'),
    request_id: z.string().nullable().describe('O `X-Request-Id` da requisição.'),
    changes: z.array(AuditChange).describe('Na ordem em que foram gravadas.'),
  })
  .meta({
    id: 'AuditEvent',
    description: 'Tudo o que uma requisição mudou.',
    examples: [
      {
        at: '2026-12-26T18:00:00.000Z',
        source: 'app',
        user: { id: 'b0000000-0000-4000-8000-000000000001', name: 'Thales' },
        agent: null,
        request_id: '01JF3Q9X2B7Y8Z',
        changes: [
          {
            id: 1042,
            table: 'transactions',
            row_id: 'f5000000-0000-4000-8000-000000000001',
            action: 'UPDATE',
            item: {
              description: 'Mercado',
              type: 'expense',
              cycle_id: 'e4000000-0000-4000-8000-000000000001',
            },
            before: { amount_cents: 4890 },
            after: { amount_cents: 8490 },
          },
        ],
      },
    ],
  });

export type AuditEventBody = z.output<typeof AuditEvent>;

/** Resposta de `GET {ws}/audit-log` (BE-170). */
export const AuditLog = z
  .object({
    items: z.array(AuditEvent).describe('Do mais recente para o mais antigo.'),
    next_cursor: z.string().nullable().describe('Cursor da próxima página; `null` na última.'),
  })
  .meta({
    id: 'AuditLog',
    description: 'Uma página do histórico de alterações.',
    examples: [{ items: [], next_cursor: null }],
  });

export type AuditLogBody = z.output<typeof AuditLog>;
