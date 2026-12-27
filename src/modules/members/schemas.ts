// Schemas Zod de entrada e saída: fonte única para validação, tipos e OpenAPI.
import { z } from 'zod';
import { uuid, WsParams } from '../../lib/schemas.js';

export const MemberParams = WsParams.extend({ userId: uuid });

const Role = z.enum(['owner', 'editor', 'viewer'], {
  error: (issue) =>
    issue.input === undefined ? 'required' : 'must be one of: owner, editor, viewer',
});

/** Membro do espaço (BE-181). */
export const Member = z
  .object({
    user_id: uuid,
    name: z.string(),
    email: z.string().nullable().describe('Só para o owner. `null` para os outros.'),
    role: Role,
    joined_at: z.iso.datetime({ offset: true }).describe('Desde quando participa.'),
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
      },
    ],
  });

export type MemberBody = z.output<typeof Member>;

/** Resposta de `GET {ws}/members` (BE-181). */
export const MemberList = z
  .object({ items: z.array(Member).describe('Do mais antigo ao mais novo no espaço.') })
  .meta({ id: 'MemberList', description: 'Membros do espaço.' });

/** Corpo de `PATCH {ws}/members/{userId}` (BE-181). */
export const UpdateMemberBody = z
  .strictObject({ role: Role.describe('Papel novo.') })
  .meta({ id: 'UpdateMember', examples: [{ role: 'viewer' }] });
