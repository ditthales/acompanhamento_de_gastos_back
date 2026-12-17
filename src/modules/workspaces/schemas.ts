// Schemas Zod de entrada e saída: fonte única para validação, tipos e OpenAPI.
import { z } from 'zod';
import { uuid } from '../../lib/schemas.js';
import { WorkspaceMembership } from '../me/schemas.js';

/** Resposta de `GET /v1/workspaces` (BE-020). */
export const WorkspaceList = z
  .object({
    items: z
      .array(WorkspaceMembership)
      .describe(
        'Workspaces não arquivados em que o usuário é membro, do mais antigo ao mais novo.',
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
      created_at: '2026-12-15T12:00:00Z',
      accounts_count: 6,
      people_count: 3,
      cycles_count: 4,
      open_cycle_id: 'e4000000-0000-4000-8000-000000000001',
    },
  ],
});

export type WorkspaceDetailBody = z.output<typeof WorkspaceDetail>;

/** Corpo de `PATCH {ws}` (BE-022). Objeto estrito: `currency` (ou qualquer outro campo) dá `400`. */
export const UpdateWorkspaceBody = z
  .strictObject({
    name: z
      .string({ error: (issue) => (issue.input === undefined ? 'required' : 'must be a string') })
      .trim()
      .min(1, 'must be at least 1 character')
      .max(80, 'must be at most 80 characters')
      .describe('Nome novo do workspace, sem espaços nas pontas (são removidos).'),
  })
  .meta({
    id: 'UpdateWorkspace',
    description:
      'Renomeia o workspace. A moeda (`currency`) não é editável no MVP: mandar o campo dá `400`.',
    examples: [{ name: 'Finanças da casa' }],
  });

export type UpdateWorkspaceInput = z.output<typeof UpdateWorkspaceBody>;
