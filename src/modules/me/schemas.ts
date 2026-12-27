// Schemas Zod de entrada e saída: fonte única para validação, tipos e OpenAPI.
import { z } from 'zod';
import { uuid } from '../../lib/schemas.js';
import { DisplayName, LOCALES, NewPassword, TimeZone, User } from '../auth/schemas.js';

const WORKSPACE_EXAMPLE = {
  id: '4c1d2e3f-5a6b-4c7d-8e9f-0a1b2c3d4e5f',
  name: 'Minhas finanças',
  currency: 'BRL',
  role: 'owner' as const,
  archived_at: null,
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
    archived_at: z.iso
      .datetime({ offset: true })
      .nullable()
      .describe('Quando foi arquivado, e daí em diante só leitura. `null` se está ativo.'),
  })
  .meta({
    id: 'WorkspaceMembership',
    description: 'Workspace em que o usuário é membro, com o papel dele.',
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
      'O espaço que abre primeiro: o escolhido em `PATCH /v1/me`. Sem escolha, ou se ele foi ' +
        'arquivado ou ficou inacessível, o mais antigo em que o usuário é owner e, sem nenhum, o ' +
        'mais antigo da lista. `null` se a lista está vazia.',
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
      email_verified_at: null,
      is_demo: false,
      workspaces: [WORKSPACE_EXAMPLE],
      default_workspace_id: WORKSPACE_EXAMPLE.id,
    },
  ],
});

export type MeBody = z.output<typeof Me>;

/**
 * Corpo de `PATCH /v1/me` (BE-016). Todos os campos são opcionais; `current_password` e
 * `new_password` vão juntos. O e-mail não muda por aqui (campo desconhecido → `400`).
 */
export const UpdateMeBody = z
  .strictObject({
    display_name: DisplayName.optional().describe(
      'Também muda o nome da pessoa "eu" de cada workspace em que o usuário é owner.',
    ),
    locale: z
      .enum(LOCALES, { error: `must be one of: ${LOCALES.join(', ')}` })
      .optional()
      .describe('Idioma da interface.'),
    timezone: TimeZone.optional().describe('Fuso horário IANA.'),
    default_workspace_id: uuid
      .nullable()
      .optional()
      .describe('Espaço que abre primeiro, não arquivado. `null` volta ao mais antigo.'),
    current_password: z
      .string({ error: 'must be a string' })
      .min(1, 'must be at least 1 character')
      .max(128, 'must be at most 128 characters')
      .optional()
      .describe('Senha atual. Obrigatória junto com `new_password`.'),
    new_password: NewPassword.optional().describe(
      'Senha nova, 10 a 128 caracteres. Derruba as outras sessões; a atual continua.',
    ),
  })
  .superRefine((body, ctx) => {
    const hasCurrent = body.current_password !== undefined;
    const hasNew = body.new_password !== undefined;
    if (hasCurrent && !hasNew) {
      ctx.addIssue({ code: 'custom', path: ['new_password'], message: 'required' });
    }
    if (hasNew && !hasCurrent) {
      ctx.addIssue({ code: 'custom', path: ['current_password'], message: 'required' });
    }
  })
  .meta({
    examples: [
      { display_name: 'Ana Souza' },
      { current_password: 'uma-senha-longa', new_password: 'outra-senha-longa' },
    ],
  });

export type UpdateMeInput = z.output<typeof UpdateMeBody>;

/** Corpo de `DELETE /v1/me` (BE-150). */
export const DeleteMeBody = z
  .strictObject({
    password: z
      .string({ error: (issue) => (issue.input === undefined ? 'required' : 'must be a string') })
      .min(1, 'must be at least 1 character')
      .max(128, 'must be at most 128 characters')
      .describe('Senha atual.'),
  })
  .meta({ examples: [{ password: 'uma-senha-longa' }] });
