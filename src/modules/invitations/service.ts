// Regras de negócio. Recebe o `tx` da transação e chama o repositório.
import { randomBytes } from 'node:crypto';
import type { Tx } from '../../db/tx.js';
import { ApiError, businessRule, notFound } from '../../lib/errors.js';
import type { WsCtx } from '../../plugins/workspace.js';
import { hashUserToken } from '../auth/user-tokens.js';
import { enqueueEmail } from '../email/outbox.js';
import {
  acceptInvitation,
  findCurrentAccess,
  findInvitedPerson,
  findInviter,
  insertInvitation,
  listInvitations,
  lockWorkspace,
  revokeInvitations,
  type InvitationRow,
} from './repository.js';
import type { AcceptedInvitationBody, CreateInvitationInput, InvitationBody } from './schemas.js';

/** Validade do convite. O texto do e-mail cita este prazo. */
export const INVITATION_TTL_DAYS = 7;
export const MAX_PENDING_INVITATIONS = 20;

const toInvitation = ({ created_at, expires_at, ...row }: InvitationRow): InvitationBody => ({
  ...row,
  created_at: created_at.toISOString(),
  expires_at: expires_at.toISOString(),
});

/** `GET {ws}/invitations` (BE-182). */
export async function getInvitations({ tx, ws }: WsCtx): Promise<{ items: InvitationBody[] }> {
  return { items: (await listInvitations(tx, ws.id)).map(toInvitation) };
}

/**
 * `POST {ws}/invitations` (BE-182): convida por e-mail e cancela o convite anterior ao mesmo endereço. Se
 * o e-mail já tem conta ou não, a resposta é a mesma.
 */
export async function createInvitation(
  { tx, ws }: WsCtx,
  appUrl: string,
  input: CreateInvitationInput,
): Promise<InvitationBody> {
  await lockWorkspace(tx, ws.id);
  const inviter = await findInviter(tx, ws.id);
  if (!inviter.verified) throw businessRule('email_not_verified');

  const current = await findCurrentAccess(tx, ws.id, input.email);
  if (current.is_member || (current.is_linked && input.access === 'person')) {
    throw new ApiError(409, 'ALREADY_MEMBER');
  }
  if (input.person_id) await assertCanLink(tx, ws.id, input.person_id, current.user_id);

  await revokeInvitations(tx, ws.id, { email: input.email });
  const pending = (await listInvitations(tx, ws.id)).filter((i) => !i.expired);
  if (pending.length >= MAX_PENDING_INVITATIONS) {
    throw businessRule('too_many_invitations', { max: MAX_PENDING_INVITATIONS });
  }

  const token = randomBytes(32).toString('base64url');
  const id = await insertInvitation(tx, ws.id, {
    id: input.id,
    email: input.email,
    access: input.access,
    personId: input.person_id,
    tokenHash: hashUserToken(token),
    ttlDays: INVITATION_TTL_DAYS,
  });
  await enqueueEmail(tx, input.email, 'convite', {
    inviter: inviter.name,
    workspace: inviter.workspace,
    access: input.access,
    // O token vai no fragmento, que o navegador não envia ao servidor.
    link: `${appUrl}/convite#token=${token}`,
  });
  return toInvitation((await listInvitations(tx, ws.id, id))[0]!);
}

async function assertCanLink(
  tx: Tx,
  workspaceId: string,
  personId: string,
  userId: string | null,
): Promise<void> {
  const person = await findInvitedPerson(tx, workspaceId, personId);
  if (!person) {
    throw new ApiError(422, 'INVALID_REFERENCE', undefined, [
      { field: 'person_id', issue: 'not_found' },
    ]);
  }
  if (person.is_self) throw businessRule('self_person');
  if (person.archived) throw businessRule('person_archived');
  if (person.linked_user_id && person.linked_user_id !== userId) {
    throw businessRule('person_already_linked');
  }
}

/** `DELETE {ws}/invitations/{id}` (BE-182): cancela, e o link deixa de valer na hora. */
export async function cancelInvitation({ tx, ws }: WsCtx, id: string): Promise<void> {
  if (!(await revokeInvitations(tx, ws.id, { id }))) throw notFound();
}

/** `POST /v1/invitations/{token}` (BE-182). Quem já aceitou recebe a mesma resposta. */
export async function acceptByToken(tx: Tx, token: string): Promise<AcceptedInvitationBody> {
  const result = await acceptInvitation(tx, hashUserToken(token));
  if (result.outcome === 'email_mismatch') throw new ApiError(403, 'INVITATION_EMAIL_MISMATCH');
  if (result.outcome !== 'ok') throw new ApiError(400, 'INVALID_TOKEN');
  const { access, workspace_id, person_id } = result;
  return { access, workspace_id: access === 'person' ? null : workspace_id, person_id };
}
