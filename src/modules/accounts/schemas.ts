// Schemas Zod de entrada e saída: fonte única para validação, tipos e OpenAPI.
import { z } from 'zod';
import { boolQuery, color, multi, uuid } from '../../lib/schemas.js';

/** Tipos de conta (enum `account_kind` do banco). */
export const AccountKind = z
  .enum(['credit_card', 'checking', 'cash', 'loan', 'other'], {
    error: () => "must be one of 'credit_card', 'checking', 'cash', 'loan', 'other'",
  })
  .describe(
    'Tipo da conta: `credit_card` (inclui cartões de loja), `checking`, `cash`, `loan` ' +
      '(empréstimos e credores) ou `other`.',
  );

export type AccountKindValue = z.output<typeof AccountKind>;

/**
 * Conta, cartão ou credor do workspace. Substitui os blocos de cartão da aba mensal e a coluna
 * "local" das prestações. Reusado pelas rotas de contas (BE-030 a BE-034).
 */
export const Account = z
  .object({
    id: uuid,
    name: z.string().describe('Nome da conta, único entre as não arquivadas do workspace.'),
    kind: AccountKind,
    institution: z.string().nullable().describe('Banco ou loja emissora.'),
    closing_day: z
      .number()
      .int()
      .nullable()
      .describe('Dia de fechamento da fatura (1 a 31). Usado para sugerir o ciclo de uma compra.'),
    due_day: z
      .number()
      .int()
      .nullable()
      .describe('Dia de vencimento (1 a 31). Sempre preenchido quando `kind = credit_card`.'),
    credit_limit_cents: z.number().int().nullable().describe('Limite de crédito em centavos.'),
    color: z.string().nullable().describe('Cor `#RRGGBB` usada na interface.'),
    sort_order: z.number().int().describe('Posição nas listas e seletores (menor primeiro).'),
    archived_at: z.iso
      .datetime({ offset: true })
      .nullable()
      .describe('Quando a conta foi arquivada; `null` se está ativa.'),
  })
  .meta({
    id: 'Account',
    description: 'Conta, cartão ou credor.',
    examples: [
      {
        id: 'c2000000-0000-4000-8000-000000000001',
        name: 'Inter',
        kind: 'credit_card',
        institution: 'Banco Inter',
        closing_day: 3,
        due_day: 10,
        credit_limit_cents: 800000,
        color: '#FF7A00',
        sort_order: 1,
        archived_at: null,
      },
    ],
  });

export type AccountBody = z.output<typeof Account>;

/** Resposta de `GET {ws}/accounts` (BE-030). */
export const AccountList = z
  .object({
    items: z
      .array(Account)
      .describe('Em ordem de `sort_order` e depois por nome, sem diferenciar maiúsculas.'),
  })
  .meta({
    id: 'AccountList',
    description: 'Contas, cartões e credores do workspace.',
    examples: [
      {
        items: [
          {
            id: 'c2000000-0000-4000-8000-000000000001',
            name: 'Inter',
            kind: 'credit_card',
            institution: 'Banco Inter',
            closing_day: 3,
            due_day: 10,
            credit_limit_cents: 800000,
            color: '#FF7A00',
            sort_order: 1,
            archived_at: null,
          },
          {
            id: 'c2000000-0000-4000-8000-000000000002',
            name: 'Nubank',
            kind: 'credit_card',
            institution: 'Nubank',
            closing_day: 1,
            due_day: 8,
            credit_limit_cents: null,
            color: '#820AD1',
            sort_order: 2,
            archived_at: null,
          },
          {
            id: 'c2000000-0000-4000-8000-000000000003',
            name: 'Conta corrente',
            kind: 'checking',
            institution: 'Banco Inter',
            closing_day: null,
            due_day: null,
            credit_limit_cents: null,
            color: null,
            sort_order: 3,
            archived_at: null,
          },
          {
            id: 'c2000000-0000-4000-8000-000000000004',
            name: 'Nu empréstimo',
            kind: 'loan',
            institution: 'Nubank',
            closing_day: null,
            due_day: 15,
            credit_limit_cents: null,
            color: null,
            sort_order: 4,
            archived_at: null,
          },
        ],
      },
    ],
  });

export type AccountListBody = z.output<typeof AccountList>;

/** Query de `GET {ws}/accounts` (BE-030). */
export const ListAccountsQuery = z.strictObject({
  include_archived: boolQuery
    .default(false)
    .describe('`true` inclui as contas arquivadas. Padrão `false`.'),
  kind: multi(AccountKind)
    .optional()
    .describe(
      'Filtra pelo tipo. Aceita vários: `kind=credit_card&kind=loan`. Sem o parâmetro, todos.',
    ),
});

export type ListAccountsInput = z.output<typeof ListAccountsQuery>;

const day = (what: string) =>
  z
    .number({ error: () => 'must be an integer between 1 and 31' })
    .int('must be an integer between 1 and 31')
    .min(1, 'must be an integer between 1 and 31')
    .max(31, 'must be an integer between 1 and 31')
    .nullable()
    .optional()
    .describe(what);

/**
 * Campos editáveis de uma conta, comuns ao `POST` (BE-031) e ao `PATCH` (BE-033). No `POST`,
 * `name` e `kind` são obrigatórios; no `PATCH`, tudo é opcional.
 */
const accountFields = {
  name: z
    .string({ error: (issue) => (issue.input === undefined ? 'required' : 'must be a string') })
    .trim()
    .min(1, 'must be at least 1 character')
    .max(60, 'must be at most 60 characters')
    .describe(
      'Nome da conta, sem espaços nas pontas (são removidos). Único entre as não arquivadas do ' +
        'workspace, sem diferenciar maiúsculas.',
    ),
  kind: AccountKind,
  institution: z
    .string({ error: () => 'must be a string' })
    .max(80, 'must be at most 80 characters')
    .nullable()
    .optional()
    .describe('Banco ou loja emissora, até 80 caracteres.'),
  closing_day: day(
    'Dia de fechamento da fatura (1 a 31), opcional. Em mês mais curto vale o último dia.',
  ),
  due_day: day('Dia de vencimento (1 a 31). **Obrigatório** quando `kind = credit_card`.'),
  credit_limit_cents: z
    .number({ error: () => 'must be an integer' })
    .int('must be an integer')
    .min(0, 'must be greater than or equal to 0')
    .nullable()
    .optional()
    .describe('Limite de crédito em centavos, ≥ 0.'),
  color: color.nullable().optional().describe('Cor `#RRGGBB` usada na interface.'),
  sort_order: z
    .number({ error: () => 'must be an integer' })
    .int('must be an integer')
    .optional()
    .describe('Posição nas listas e seletores (menor primeiro). Padrão 0.'),
};

/**
 * Corpo de `POST {ws}/accounts` (BE-031): os campos de `Account` menos `archived_at`, com `name` e
 * `kind` obrigatórios. Cartão (`credit_card`) exige `due_day`; o banco também recusa, por `CHECK`.
 */
export const CreateAccountBody = z
  .strictObject({
    id: uuid.optional().describe('Gerado pelo cliente (opcional). Repetido dá `409 DUPLICATE_ID`.'),
    ...accountFields,
  })
  .refine((a) => a.kind !== 'credit_card' || a.due_day != null, {
    path: ['due_day'],
    message: 'required for credit_card',
  })
  .meta({
    id: 'CreateAccount',
    description:
      'Cadastra um cartão, conta ou credor. Cartão novo ganha fatura em cada ciclo `open` ou ' +
      '`planned`.',
    examples: [
      {
        name: 'Inter',
        kind: 'credit_card',
        institution: 'Banco Inter',
        closing_day: 3,
        due_day: 10,
        color: '#FF7A00',
      },
    ],
  });

export type CreateAccountInput = z.output<typeof CreateAccountBody>;

/**
 * Corpo de `PATCH {ws}/accounts/{id}` (BE-033). Todos os campos de `CreateAccount` opcionais (sem
 * `id`); `{}` devolve a conta como está. `archived` só aceita `false` (desarquivar): arquivar é pelo
 * `DELETE` (BE-034). A exigência de `due_day` para cartão vale para o **resultado** (conta atual +
 * mudanças) e é conferida no serviço.
 */
export const UpdateAccountBody = z
  .strictObject({
    ...accountFields,
    name: accountFields.name.optional(),
    kind: AccountKind.optional(),
    archived: z
      .literal(false, { error: () => 'must be false (use DELETE to archive)' })
      .optional()
      .describe(
        '`false` desarquiva a conta. Arquivar é pelo `DELETE`. Desarquivar com outra conta ativa ' +
          'de mesmo nome dá `409 DUPLICATE_NAME`.',
      ),
  })
  .meta({
    id: 'UpdateAccount',
    description:
      'Edita uma conta, cartão ou credor, ou a desarquiva. Só os campos enviados mudam. Mudar ' +
      '`closing_day`/`due_day` de um cartão recalcula as faturas não pagas dos ciclos não ' +
      'fechados.',
    examples: [{ color: '#00A868' }, { due_day: 15 }, { kind: 'checking' }, { archived: false }],
  });

export type UpdateAccountInput = z.output<typeof UpdateAccountBody>;
