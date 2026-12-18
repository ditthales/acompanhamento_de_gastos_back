// Schemas Zod de entrada e saída: fonte única para validação, tipos e OpenAPI.
import { z } from 'zod';
import { boolQuery, uuid } from '../../lib/schemas.js';

/**
 * Pessoa do workspace: alguém com quem o dinheiro é dividido ou trocado (parceira, mãe, pai), ou a
 * própria pessoa "eu" (`is_self`). Reusado pelas rotas de pessoas (BE-023 a BE-026).
 */
export const Person = z
  .object({
    id: uuid,
    name: z.string().describe('Nome da pessoa, único entre as não arquivadas do workspace.'),
    is_self: z
      .boolean()
      .describe('`true` só para a pessoa "eu", criada no cadastro. Não pode ser arquivada.'),
    notes: z.string().nullable().describe('Observações livres.'),
    archived_at: z.iso
      .datetime({ offset: true })
      .nullable()
      .describe('Quando a pessoa foi arquivada; `null` se está ativa.'),
  })
  .meta({
    id: 'Person',
    description: 'Pessoa com quem o dinheiro é dividido ou trocado.',
    examples: [
      {
        id: 'a1000000-0000-4000-8000-000000000002',
        name: 'Parceira',
        is_self: false,
        notes: null,
        archived_at: null,
      },
    ],
  });

export type PersonBody = z.output<typeof Person>;

/** Item de `GET {ws}/people` (BE-023): a pessoa e o saldo dela somando todos os ciclos. */
export const PersonListItem = Person.extend({
  balance_cents: z
    .number()
    .int()
    .describe(
      'Saldo total da pessoa em todos os ciclos, em centavos (o mesmo `total_balance_cents` de ' +
        '`GET {ws}/people/{id}/balances`): positivo, ela me deve; negativo, eu devo a ela. ' +
        'Para "eu" é sempre 0.',
    ),
}).meta({ id: 'PersonListItem', description: 'Pessoa com o saldo total.' });

export type PersonListItemBody = z.output<typeof PersonListItem>;

/** Resposta de `GET {ws}/people` (BE-023). */
export const PersonList = z
  .object({
    items: z
      .array(PersonListItem)
      .describe('"Eu" primeiro; as demais em ordem alfabética, sem diferenciar maiúsculas.'),
  })
  .meta({
    id: 'PersonList',
    description: 'Pessoas do workspace, incluindo "eu".',
    examples: [
      {
        items: [
          {
            id: 'a1000000-0000-4000-8000-000000000001',
            name: 'Ana',
            is_self: true,
            notes: null,
            archived_at: null,
            balance_cents: 0,
          },
          {
            id: 'a1000000-0000-4000-8000-000000000003',
            name: 'Mãe',
            is_self: false,
            notes: null,
            archived_at: null,
            balance_cents: 45000,
          },
          {
            id: 'a1000000-0000-4000-8000-000000000002',
            name: 'Parceira',
            is_self: false,
            notes: null,
            archived_at: null,
            balance_cents: 68210,
          },
        ],
      },
    ],
  });

export type PersonListBody = z.output<typeof PersonList>;

/** Query de `GET {ws}/people` (BE-023). */
export const ListPeopleQuery = z.strictObject({
  include_archived: boolQuery
    .default(false)
    .describe('`true` inclui as pessoas arquivadas. Padrão `false`.'),
});

export type ListPeopleInput = z.output<typeof ListPeopleQuery>;

/**
 * Corpo de `POST {ws}/people` (BE-024). Objeto estrito: `is_self` (ou qualquer outro campo) dá
 * `400`, porque "eu" só é criada no cadastro.
 */
export const CreatePersonBody = z
  .strictObject({
    id: uuid.optional().describe('Gerado pelo cliente (opcional). Repetido dá `409 DUPLICATE_ID`.'),
    name: z
      .string({ error: (issue) => (issue.input === undefined ? 'required' : 'must be a string') })
      .trim()
      .min(1, 'must be at least 1 character')
      .max(60, 'must be at most 60 characters')
      .describe(
        'Nome da pessoa, sem espaços nas pontas (são removidos). Único entre as não arquivadas ' +
          'do workspace, sem diferenciar maiúsculas.',
      ),
    notes: z
      .string({ error: () => 'must be a string' })
      .max(500, 'must be at most 500 characters')
      .nullable()
      .optional()
      .describe('Observações livres, até 500 caracteres.'),
  })
  .meta({
    id: 'CreatePerson',
    description: 'Cadastra alguém com quem o dinheiro é dividido. `is_self` não é aceito.',
    examples: [{ name: 'Parceira' }],
  });

export type CreatePersonInput = z.output<typeof CreatePersonBody>;

/**
 * Corpo de `PATCH {ws}/people/{id}` (BE-025). Todos os campos são opcionais; `{}` devolve a pessoa
 * como está. `archived` só aceita `false` (desarquivar): arquivar é pelo `DELETE` (BE-026), que
 * tem as validações. `is_self` (ou qualquer outro campo) dá `400`.
 */
export const UpdatePersonBody = z
  .strictObject({
    name: z
      .string({ error: () => 'must be a string' })
      .trim()
      .min(1, 'must be at least 1 character')
      .max(60, 'must be at most 60 characters')
      .optional()
      .describe(
        'Nome novo, sem espaços nas pontas (são removidos). Único entre as não arquivadas do ' +
          'workspace, sem diferenciar maiúsculas. Renomear "eu" é permitido.',
      ),
    notes: z
      .string({ error: () => 'must be a string' })
      .max(500, 'must be at most 500 characters')
      .nullable()
      .optional()
      .describe('Observações livres, até 500 caracteres. `null` apaga.'),
    archived: z
      .literal(false, { error: () => 'must be false (use DELETE to archive)' })
      .optional()
      .describe(
        '`false` desarquiva a pessoa. Arquivar é pelo `DELETE`. Desarquivar com outra pessoa ' +
          'ativa de mesmo nome dá `409 DUPLICATE_NAME`.',
      ),
  })
  .meta({
    id: 'UpdatePerson',
    description: 'Edita nome e notas de uma pessoa, ou a desarquiva. Só os campos enviados mudam.',
    examples: [{ notes: 'reembolsa até dia 10' }, { archived: false }],
  });

export type UpdatePersonInput = z.output<typeof UpdatePersonBody>;

/** Query de `DELETE {ws}/people/{id}` (BE-026). */
export const ArchivePersonQuery = z.strictObject({
  dry_run: boolQuery
    .default(false)
    .describe(
      '`true` não arquiva: devolve `200` com o saldo em aberto e as regras ativas que usam a ' +
        'pessoa, para o frontend confirmar antes. Padrão `false`.',
    ),
});

export type ArchivePersonQueryInput = z.output<typeof ArchivePersonQuery>;

/** Resposta de `DELETE {ws}/people/{id}?dry_run=true` (BE-026). */
export const ArchivePersonPreview = z
  .object({
    open_balance_cents: z
      .number()
      .int()
      .describe(
        'Saldo da pessoa somando todos os ciclos, em centavos (o mesmo `balance_cents` de ' +
          '`GET {ws}/people`). Diferente de 0 não impede o arquivamento, mas o frontend avisa.',
      ),
    split_rules: z
      .array(uuid)
      .describe(
        'Ids das regras de divisão ativas em que a pessoa participa. Se não estiver vazia, o ' +
          '`DELETE` real dá `422 used_in_split_rule`.',
      ),
  })
  .meta({
    id: 'ArchivePersonPreview',
    description: 'O que o arquivamento da pessoa implica, sem arquivar (`dry_run=true`).',
    examples: [{ open_balance_cents: 15000, split_rules: [] }],
  });

export type ArchivePersonPreviewBody = z.output<typeof ArchivePersonPreview>;
