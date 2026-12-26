// Regras de negócio. Recebe o `tx` da transação e chama o repositório.
import { withAnonTx, type Tx } from '../../db/tx.js';
import { businessRule, notFound } from '../../lib/errors.js';
import type { WsCtx } from '../../plugins/workspace.js';
import { enqueueEmail } from '../email/outbox.js';
import {
  countActiveGrants,
  findActiveGrantByToken,
  findGrantNotice,
  insertOauthGrant,
  insertTokenGrant,
  listGrants,
  lockGrants,
  revokeGrant,
  touchGrant,
  type ActiveGrant,
  type AgentScope,
  type GrantRow,
} from './repository.js';
import type { AgentGrantBody, CreateAgentGrantInput, CreatedAgentGrantBody } from './schemas.js';
import { AGENT_TOKEN_PREFIX, createAgentToken, hashAgentToken } from './token.js';

/** Acessos ativos por pessoa em cada espaço. */
export const MAX_ACTIVE_GRANTS = 10;

const toGrant = (row: GrantRow): AgentGrantBody => ({
  ...row,
  created_at: row.created_at.toISOString(),
  expires_at: row.expires_at.toISOString(),
  last_used_at: row.last_used_at?.toISOString() ?? null,
});

/** De quem são os acessos que este membro vê e revoga: o dono, os de todos; os outros, só os seus. */
const visibleOwner = ({ ws, userId }: WsCtx) => (ws.role === 'owner' ? undefined : userId);

/** `GET {ws}/agent-grants` (BE-162). */
export async function listAgentGrants(ctx: WsCtx): Promise<{ items: AgentGrantBody[] }> {
  return { items: (await listGrants(ctx.tx, ctx.ws.id, visibleOwner(ctx))).map(toGrant) };
}

/**
 * `POST {ws}/agent-grants` (BE-162): cria um token de agente e avisa a pessoa por e-mail, para um token
 * criado por outra pessoa numa sessão aberta não passar despercebido. Mais de 10 ativos: `422`.
 */
export async function createAgentGrant(
  { tx, ws, userId }: WsCtx,
  appUrl: string,
  input: CreateAgentGrantInput,
): Promise<CreatedAgentGrantBody> {
  await assertRoomForGrant(tx, ws.id, userId);
  const token = createAgentToken();
  const row = await insertTokenGrant(tx, ws.id, userId, {
    id: input.id,
    name: input.name,
    scopes: input.scopes,
    tokenHash: hashAgentToken(token),
    days: input.expires_in_days,
  });
  await notifyGrant(tx, appUrl, ws.id, userId, row.name);
  return { ...toGrant(row), token };
}

/** Já com 10 acessos ativos: `422`. Trava as criações desta pessoa até o fim da transação. */
export async function assertRoomForGrant(tx: Tx, workspaceId: string, userId: string) {
  await lockGrants(tx, workspaceId, userId);
  if ((await countActiveGrants(tx, workspaceId, userId)) >= MAX_ACTIVE_GRANTS) {
    throw businessRule('too_many_agent_grants', { limit: MAX_ACTIVE_GRANTS });
  }
}

/** Avisa a pessoa de que um agente ganhou acesso. Precisa da transação dela: o nome do espaço tem RLS. */
export async function notifyGrant(
  tx: Tx,
  appUrl: string,
  workspaceId: string,
  userId: string,
  name: string,
): Promise<void> {
  const notice = await findGrantNotice(tx, workspaceId, userId);
  await enqueueEmail(tx, notice.email, 'agente_autorizado', {
    name,
    workspace: notice.workspace,
    link: `${appUrl}/configuracoes/agentes`,
  });
}

/** Um acesso por OAuth acaba depois de tantos dias sem uso. */
export const OAUTH_IDLE_DAYS = 30;

/** Acesso autorizado por OAuth (BE-165). O aviso já saiu quando a pessoa autorizou. */
export async function createOauthGrant(
  tx: Tx,
  grant: {
    workspaceId: string;
    userId: string;
    name: string;
    clientId: string;
    scopes: AgentScope[];
  },
): Promise<string> {
  return insertOauthGrant(tx, { ...grant, days: OAUTH_IDLE_DAYS });
}

export { revokeLeakedGrant } from './repository.js';

/** `DELETE {ws}/agent-grants/{id}` (BE-162): vale já na próxima chamada do agente. */
export async function revokeAgentGrant(ctx: WsCtx, grantId: string): Promise<void> {
  if (!(await revokeGrant(ctx.tx, ctx.ws.id, grantId, visibleOwner(ctx)))) throw notFound();
}

/**
 * A autorização de um token de agente para o espaço pedido. Token inexistente, revogado, vencido, de
 * conta excluída ou de outro espaço dão todos `undefined`: quem chama não fica sabendo qual foi.
 */
export async function verifyAgentToken(
  token: string,
  workspaceId: string,
): Promise<ActiveGrant | undefined> {
  if (!token.startsWith(AGENT_TOKEN_PREFIX)) return undefined;
  const grant = await withAnonTx((tx) => findActiveGrantByToken(tx, hashAgentToken(token)));
  return grant?.workspace_id === workspaceId ? grant : undefined;
}

/** Anota o último uso, no máximo uma vez por minuto, para não gravar a cada chamada (BE-163). */
export async function recordAgentUse(grant: ActiveGrant): Promise<void> {
  if (grant.touch) await withAnonTx((tx) => touchGrant(tx, grant.id));
}
