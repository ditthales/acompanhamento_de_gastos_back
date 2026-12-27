// Regras de negócio. Recebe o `tx` da transação e chama o repositório.
import { ApiError, notFound } from '../../lib/errors.js';
import type { Role, WsCtx } from '../../plugins/workspace.js';
import { revokeWorkspaceGrants } from '../agents/service.js';
import { revokeInvitations } from '../invitations/repository.js';
import {
  listGuests,
  listMembers,
  lockAndCountOwners,
  removeMember,
  setMemberRole,
  type MemberRow,
} from './repository.js';
import type { MemberBody, MemberListBody } from './schemas.js';

const toMember = ({ email, joined_at, ...row }: MemberRow, viewer: Role): MemberBody => ({
  ...row,
  email: viewer === 'owner' ? email : null,
  joined_at: joined_at.toISOString(),
});

/** `GET {ws}/members` (BE-181). O e-mail dos outros só o dono vê. */
export async function getMembers({ tx, ws }: WsCtx): Promise<MemberListBody> {
  const guests = await listGuests(tx, ws.id);
  return {
    items: (await listMembers(tx, ws.id)).map((row) => toMember(row, ws.role)),
    guests: guests.map((g) => ({ ...g, email: ws.role === 'owner' ? g.email : null })),
  };
}

/**
 * Trava as mudanças de dono do espaço e devolve o membro e se ele é o único dono. O papel de quem pede é
 * conferido de novo: outro dono pode tê-lo rebaixado enquanto este pedido esperava a trava.
 */
async function lockMember({ tx, ws, userId }: WsCtx, targetId: string) {
  const owners = await lockAndCountOwners(tx, ws.id);
  const [me] = await listMembers(tx, ws.id, userId);
  if (!me) throw new ApiError(404, 'WORKSPACE_NOT_FOUND');
  if (me.role !== 'owner') throw new ApiError(403, 'FORBIDDEN');
  const [member] = await listMembers(tx, ws.id, targetId);
  return { member, isLastOwner: member?.role === 'owner' && owners === 1 };
}

/** Quem deixa de ser dono não convida mais ninguém, nem pelos links que já mandou (BE-182). */
const cancelInvitationsOf = ({ tx, ws }: WsCtx, inviterId: string) =>
  revokeInvitations(tx, ws.id, { inviterId });

/**
 * `PATCH {ws}/members/{userId}` (BE-181). Rebaixar o único dono: `409 LAST_OWNER`. Quem passa a `viewer`
 * perde os acessos de agentes, que ele não poderia mais ver nem revogar.
 */
export async function updateMember(ctx: WsCtx, targetId: string, role: Role): Promise<MemberBody> {
  const { member, isLastOwner } = await lockMember(ctx, targetId);
  if (!member) throw notFound();
  if (isLastOwner && role !== 'owner') throw new ApiError(409, 'LAST_OWNER');
  if (member.role === 'owner' && role !== 'owner') await cancelInvitationsOf(ctx, targetId);
  if (member.role !== role) await setMemberRole(ctx.tx, ctx.ws.id, targetId, role);
  if (role === 'viewer') await revokeWorkspaceGrants(ctx.tx, ctx.ws.id, targetId);
  // Quem se rebaixou já não vê os e-mails.
  return toMember({ ...member, role }, targetId === ctx.userId ? role : 'owner');
}

/**
 * `DELETE {ws}/members/{userId}` (BE-181): o dono remove alguém (também quem só vê o que deve), ou a
 * pessoa sai. Os acessos de agentes
 * dela saem junto (chave estrangeira), e os lançamentos ficam. O único dono não sai: `409 LAST_OWNER`.
 */
export async function deleteMember(ctx: WsCtx, targetId: string): Promise<void> {
  if (ctx.ws.role === 'owner') {
    const { isLastOwner } = await lockMember(ctx, targetId);
    if (isLastOwner) throw new ApiError(409, 'LAST_OWNER');
    await cancelInvitationsOf(ctx, targetId);
  } else if (targetId !== ctx.userId) {
    throw new ApiError(403, 'FORBIDDEN');
  }
  if (!(await removeMember(ctx.tx, ctx.ws.id, targetId))) throw notFound();
}
