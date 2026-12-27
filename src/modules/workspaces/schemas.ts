// Schemas Zod de entrada e saída: fonte única para validação, tipos e OpenAPI.
import { z } from 'zod';
import { boolQuery, uuid } from '../../lib/schemas.js';
import { WorkspaceMembership } from '../me/schemas.js';

/** Resposta de `GET /v1/workspaces` (BE-020). */
export const WorkspaceList = z
  .object({
    items: z
      .array(WorkspaceMembership)
      .describe(
        'Workspaces em que o usuário é membro, do mais antigo ao mais novo. Os arquivados só vêm ' +
          'com `include_archived=true`.',
      ),
  })
  .meta({
    id: 'WorkspaceList',
    description: 'Workspaces do usuário logado.',
    examples: [
      {
        items: [
          {
            id: '4c1d2e3f-5a6b-4c7d-8e9f-0a1b2c3d4e5f',
            name: 'Minhas finanças',
            currency: 'BRL',
            role: 'owner',
            archived_at: null,
          },
        ],
      },
    ],
  });

export type WorkspaceListBody = z.output<typeof WorkspaceList>;

/** Resposta de `GET {ws}` (BE-021): o workspace, o papel do usuário e contadores do onboarding. */
export const WorkspaceDetail = WorkspaceMembership.extend({
  created_at: z.iso.datetime({ offset: true }).describe('Quando o workspace foi criado.'),
  accounts_count: z.number().int().describe('Contas e cartões não arquivados.'),
  people_count: z
    .number()
    .int()
    .describe('Pessoas não arquivadas, sem contar a pessoa "eu" (`is_self`).'),
  cycles_count: z.number().int().describe('Ciclos de qualquer status.'),
  open_cycle_id: uuid
    .nullable()
    .describe('Ciclo atual (`status = open`), no máximo um por workspace. `null` se não houver.'),
  self_person_name: z
    .string()
    .nullable()
    .describe(
      'A pessoa "eu" do espaço: "minha parte" é sempre a dela, mesmo que outro membro veja.',
    ),
}).meta({
  id: 'WorkspaceDetail',
  description:
    'Detalhe do workspace. O frontend usa os contadores para decidir se mostra o onboarding ' +
    '(sem contas, sem pessoas, sem ciclo) e `open_cycle_id` para abrir o painel direto.',
  examples: [
    {
      id: '4c1d2e3f-5a6b-4c7d-8e9f-0a1b2c3d4e5f',
      name: 'Minhas finanças',
      currency: 'BRL',
      role: 'owner',
      archived_at: null,
      created_at: '2026-12-15T12:00:00Z',
      accounts_count: 6,
      people_count: 3,
      cycles_count: 4,
      open_cycle_id: 'e4000000-0000-4000-8000-000000000001',
      self_person_name: 'Ana',
    },
  ],
});

export type WorkspaceDetailBody = z.output<typeof WorkspaceDetail>;

const Name = z
  .string({ error: (issue) => (issue.input === undefined ? 'required' : 'must be a string') })
  .trim()
  .min(1, 'must be at least 1 character')
  .max(80, 'must be at most 80 characters');

/** Query de `GET /v1/workspaces` (BE-020, BE-180). */
export const ListWorkspacesQuery = z.strictObject({
  include_archived: boolQuery
    .default(false)
    .describe('`true` traz também os arquivados. Padrão `false`.'),
});

export type ListWorkspacesInput = z.output<typeof ListWorkspacesQuery>;

/** Corpo de `POST /v1/workspaces` (BE-180). */
export const CreateWorkspaceBody = z
  .strictObject({
    id: uuid.optional().describe('UUID gerado pelo cliente. Repetido: `409 DUPLICATE_ID`.'),
    name: Name.describe('Nome do espaço, sem espaços nas pontas (são removidos).'),
  })
  .meta({ id: 'CreateWorkspace', examples: [{ name: 'Casa' }] });

export type CreateWorkspaceInput = z.output<typeof CreateWorkspaceBody>;

/** Corpo de `PATCH {ws}` (BE-022, BE-180). Objeto estrito: `currency` (ou qualquer outro campo) dá `400`. */
export const UpdateWorkspaceBody = z
  .strictObject({
    name: Name.optional().describe(
      'Nome novo do workspace, sem espaços nas pontas (são removidos).',
    ),
    archived: z
      .literal(false, { error: 'must be false (use DELETE to archive)' })
      .optional()
      .describe('`false` restaura um espaço arquivado.'),
  })
  .refine((body) => body.name !== undefined || body.archived !== undefined, {
    path: ['name'],
    message: 'required',
  })
  .meta({
    id: 'UpdateWorkspace',
    description:
      'Renomeia ou restaura o workspace. A moeda (`currency`) não é editável: mandar o campo dá `400`.',
    examples: [{ name: 'Finanças da casa' }, { archived: false }],
  });

export type UpdateWorkspaceInput = z.output<typeof UpdateWorkspaceBody>;
