// Schemas Zod de entrada e saída: fonte única para validação, tipos e OpenAPI.
import { z } from 'zod';
import { User } from '../auth/schemas.js';

const WORKSPACE_EXAMPLE = {
  id: '4c1d2e3f-5a6b-4c7d-8e9f-0a1b2c3d4e5f',
  name: 'Minhas finanças',
  currency: 'BRL',
  role: 'owner' as const,
};

/**
 * Workspace visto por um membro: dados básicos e o papel do usuário nele. Item de `GET /v1/me`
 * (BE-015) e de `GET /v1/workspaces` (BE-020).
 */
export const WorkspaceMembership = z
  .object({
    id: z.uuid(),
    name: z.string(),
    currency: z.string().describe('Código ISO 4217 da moeda (no MVP, sempre `BRL`).'),
    role: z.enum(['owner', 'editor', 'viewer']).describe('Papel do usuário neste workspace.'),
  })
  .meta({
    id: 'WorkspaceMembership',
    description: 'Workspace não arquivado em que o usuário é membro, com o papel dele.',
    examples: [WORKSPACE_EXAMPLE],
  });

export type WorkspaceMembershipBody = z.output<typeof WorkspaceMembership>;

/** Resposta de `GET /v1/me` (BE-015). */
export const Me = User.extend({
  workspaces: z
    .array(WorkspaceMembership)
    .describe('Workspaces não arquivados em que o usuário é membro, do mais antigo ao mais novo.'),
  default_workspace_id: z
    .uuid()
    .nullable()
    .describe(
      'Primeiro workspace da lista em que o usuário é owner (no MVP, o pessoal). `null` se não ' +
        'houver nenhum.',
    ),
}).meta({
  id: 'Me',
  description: 'Usuário logado e os workspaces dele.',
  examples: [
    {
      id: '9b2f6c1e-3a4d-4e5f-8a6b-7c8d9e0f1a2b',
      email: 'ana@exemplo.com',
      display_name: 'Ana',
      locale: 'pt-BR',
      timezone: 'America/Sao_Paulo',
      workspaces: [WORKSPACE_EXAMPLE],
      default_workspace_id: WORKSPACE_EXAMPLE.id,
    },
  ],
});

export type MeBody = z.output<typeof Me>;
