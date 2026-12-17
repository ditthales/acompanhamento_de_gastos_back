// Schemas Zod de entrada e saída: fonte única para validação, tipos e OpenAPI.
import { z } from 'zod';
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
