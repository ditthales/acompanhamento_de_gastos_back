// Schemas Zod de entrada e saída: fonte única para validação, tipos e OpenAPI.
import { z } from 'zod';
import { uuid, WsParams } from '../../lib/schemas.js';

export const MemberParams = WsParams.extend({ userId: uuid });

const Role = z.enum(['owner', 'editor', 'viewer'], {
  error: (issue) =>
    issue.input === undefined ? 'required' : 'must be one of: owner, editor, viewer',
});

const LinkedPerson = z.object({ id: uuid, name: z.string() });

/** Membro do espaço (BE-181). */
export const Member = z
  .object({
    user_id: uuid,
    name: z.string(),
    email: z.string().nullable().describe('Só para o owner. `null` para os outros.'),
    role: Role,
    joined_at: z.iso.datetime({ offset: true }).describe('Desde quando participa.'),
    person: LinkedPerson.nullable().describe('Cadastro do espaço ligado a este membro, se houver.'),
  })
  .meta({
    id: 'Member',
    description: 'Quem participa do espaço, com o papel.',
    examples: [
      {
        user_id: '9b2f6c1e-3a4d-4e5f-8a6b-7c8d9e0f1a2b',
        name: 'Ana',
        email: 'ana@exemplo.com',
        role: 'owner',
        joined_at: '2026-12-15T12:00:00.000Z',
        person: null,
      },
    ],
  });

export type MemberBody = z.output<typeof Member>;

/** Quem só vê o que deve (BE-182). */
const Guest = Member.pick({ user_id: true, name: true, email: true })
  .extend({ person: LinkedPerson })
  .meta({ id: 'Guest', description: 'Pessoa do cadastro que usa o app e só vê o que deve.' });

/** Resposta de `GET {ws}/members` (BE-181). */
export const MemberList = z
  .object({
    items: z.array(Member).describe('Do mais antigo ao mais novo no espaço.'),
    guests: z
      .array(Guest)
      .describe('Quem aceitou um convite `person`: não é membro e só vê o que deve.'),
  })
  .meta({ id: 'MemberList', description: 'Quem tem acesso ao espaço.' });

export type MemberListBody = z.output<typeof MemberList>;

/** Corpo de `PATCH {ws}/members/{userId}` (BE-181). */
export const UpdateMemberBody = z
  .strictObject({ role: Role.describe('Papel novo.') })
  .meta({ id: 'UpdateMember', examples: [{ role: 'viewer' }] });
