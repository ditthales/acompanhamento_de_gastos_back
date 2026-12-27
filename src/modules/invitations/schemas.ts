// Schemas Zod de entrada e saída: fonte única para validação, tipos e OpenAPI.
import { z } from 'zod';
import { uuid } from '../../lib/schemas.js';
import { Email } from '../auth/schemas.js';

const Access = z
  .enum(['editor', 'viewer', 'person'], {
    error: (issue) =>
      issue.input === undefined ? 'required' : 'must be one of: editor, viewer, person',
  })
  .describe(
    '`editor`: o espaço inteiro, e lança. `viewer`: o espaço inteiro, sem alterar. `person`: só o que ' +
      'a pessoa deve.',
  );
export type Access = z.output<typeof Access>;

const timestamp = z.iso.datetime({ offset: true });
const EXPIRES = '2027-01-03T12:00:00.000Z';

/** Convite sem resposta (BE-182). O link nunca aparece aqui: só vai no e-mail. */
export const Invitation = z
  .object({
    id: uuid,
    email: z.string(),
    access: Access,
    person: z
      .object({ id: uuid, name: z.string() })
      .nullable()
      .describe('Cadastro que fica ligado a quem aceitar.'),
    invited_by: z.object({ user_id: uuid, name: z.string() }),
    created_at: timestamp,
    expires_at: timestamp,
    expired: z.boolean().describe('Venceu sem resposta: convide de novo.'),
  })
  .meta({
    id: 'Invitation',
    description: 'Convite para o espaço, à espera de resposta.',
    examples: [
      {
        id: '5d1f8a2b-6c7e-4f90-8a1b-2c3d4e5f6a7b',
        email: 'bia@exemplo.com',
        access: 'editor',
        person: { id: 'a1000000-0000-4000-8000-000000000002', name: 'Bia' },
        invited_by: { user_id: '9b2f6c1e-3a4d-4e5f-8a6b-7c8d9e0f1a2b', name: 'Ana' },
        created_at: '2026-12-27T12:00:00.000Z',
        expires_at: EXPIRES,
        expired: false,
      },
    ],
  });
export type InvitationBody = z.output<typeof Invitation>;

/** Resposta de `GET {ws}/invitations` (BE-182). */
export const InvitationList = z
  .object({ items: z.array(Invitation).describe('Do mais novo ao mais antigo.') })
  .meta({ id: 'InvitationList', description: 'Convites sem resposta, vencidos também.' });

/** Corpo de `POST {ws}/invitations` (BE-182). */
export const CreateInvitationBody = z
  .strictObject({
    id: uuid.optional(),
    email: Email,
    access: Access,
    person_id: uuid
      .optional()
      .describe('Cadastro da pessoa no espaço. Obrigatório em `person`, opcional nos outros.'),
  })
  .refine((body) => body.access !== 'person' || body.person_id !== undefined, {
    path: ['person_id'],
    message: 'required',
  })
  .meta({
    id: 'CreateInvitation',
    examples: [
      {
        email: 'mae@exemplo.com',
        access: 'person',
        person_id: 'a1000000-0000-4000-8000-000000000003',
      },
    ],
  });
export type CreateInvitationInput = z.output<typeof CreateInvitationBody>;

export const InvitationTokenParams = z.object({
  token: z.string().max(200, 'must be at most 200 characters').describe('O que veio no link.'),
});

/** Resposta de `GET /v1/invitations/{token}` (BE-182). */
export const InvitationPreview = z
  .object({
    inviter_name: z.string().describe('Quem convidou.'),
    workspace_name: z.string(),
    email: z.string().describe('Só a conta com este e-mail pode aceitar.'),
    access: Access,
    expires_at: timestamp,
    has_account: z
      .boolean()
      .describe('Já existe conta com este e-mail: entrar, em vez de cadastrar.'),
  })
  .meta({
    id: 'InvitationPreview',
    description: 'O que o convite oferece, para quem abriu o link.',
    examples: [
      {
        inviter_name: 'Ana',
        workspace_name: 'Casa',
        email: 'bia@exemplo.com',
        access: 'editor',
        expires_at: EXPIRES,
        has_account: false,
      },
    ],
  });
export type InvitationPreviewBody = z.output<typeof InvitationPreview>;

/** Resposta de `POST /v1/invitations/{token}` (BE-182). */
export const AcceptedInvitation = z
  .object({
    access: Access,
    workspace_id: uuid
      .nullable()
      .describe(
        'Espaço em que a pessoa entrou. `null` em `person`: o espaço continua fechado a ela.',
      ),
    person_id: uuid.nullable().describe('Cadastro ligado a ela.'),
  })
  .meta({
    id: 'AcceptedInvitation',
    examples: [
      {
        access: 'editor',
        workspace_id: 'c1000000-0000-4000-8000-000000000001',
        person_id: null,
      },
    ],
  });
export type AcceptedInvitationBody = z.output<typeof AcceptedInvitation>;
