// Os tokens de uma autorização por OAuth (BE-166): emitir, renovar e revogar.
import { randomBytes } from 'node:crypto';
import { withAnonTx, type Tx } from '../../db/tx.js';
import {
  extendGrant,
  insertGrantToken,
  lockGrantToken,
  markGrantTokenUsed,
  revokeLeakedGrant,
  type AgentScope,
} from './repository.js';
import { createAgentToken, hashAgentToken } from './token.js';

/** Um acesso por OAuth acaba depois de tantos dias sem ser renovado. */
export const OAUTH_IDLE_DAYS = 30;
export const ACCESS_TOKEN_SECONDS = 60 * 60;
const REFRESH_TOKEN_SECONDS = OAUTH_IDLE_DAYS * 24 * 60 * 60;
/**
 * O mesmo token de renovação ainda vale por este tempo depois de trocado, como na sessão do app (BE-013):
 * cobre a resposta que se perdeu e duas renovações ao mesmo tempo.
 */
const REUSE_GRACE_SECONDS = 10;

const REFRESH_TOKEN_PREFIX = 'agr_';

export interface IssuedTokens {
  accessToken: string;
  refreshToken: string;
  scopes: AgentScope[];
}

/** Um par novo para a autorização. O de acesso tem o formato do token criado à mão. */
export async function issueTokens(
  tx: Tx,
  grant: { id: string; scopes: AgentScope[] },
): Promise<IssuedTokens> {
  const accessToken = createAgentToken();
  const refreshToken = REFRESH_TOKEN_PREFIX + randomBytes(32).toString('base64url');
  await insertGrantToken(tx, grant.id, 'access', hashAgentToken(accessToken), ACCESS_TOKEN_SECONDS);
  await insertGrantToken(
    tx,
    grant.id,
    'refresh',
    hashAgentToken(refreshToken),
    REFRESH_TOKEN_SECONDS,
  );
  return { accessToken, refreshToken, scopes: grant.scopes };
}

/**
 * Troca o token de renovação por um par novo e adia o fim da autorização. `undefined` se ele não vale,
 * sem dizer o motivo.
 *
 * Usado de novo fora da tolerância: alguém o copiou, e a autorização inteira é revogada, com os tokens de
 * acesso que ainda valiam.
 */
export async function refreshTokens(
  refreshToken: string,
  { clientId, workspaceId }: { clientId: string; workspaceId: string | undefined },
): Promise<IssuedTokens | undefined> {
  return withAnonTx(async (tx) => {
    const token = await lockGrantToken(tx, hashAgentToken(refreshToken), REUSE_GRACE_SECONDS);
    if (
      token?.kind !== 'refresh' ||
      !token.active ||
      token.client_id !== clientId ||
      (workspaceId !== undefined && token.workspace_id !== workspaceId)
    ) {
      return undefined;
    }
    if (token.used && !token.used_within_grace) {
      await revokeLeakedGrant(tx, token.grant_id);
      return undefined;
    }
    if (!token.used) await markGrantTokenUsed(tx, token.id);
    await extendGrant(tx, token.grant_id, OAUTH_IDLE_DAYS);
    return issueTokens(tx, { id: token.grant_id, scopes: token.scopes });
  });
}

/**
 * Desconectar pelo aplicativo: qualquer um dos tokens encerra a autorização inteira. Token desconhecido,
 * de outro cliente ou já sem valor não faz nada (RFC 7009).
 */
export async function revokeByToken(token: string, clientId: string): Promise<void> {
  await withAnonTx(async (tx) => {
    const found = await lockGrantToken(tx, hashAgentToken(token), REUSE_GRACE_SECONDS);
    if (found?.client_id === clientId) await revokeLeakedGrant(tx, found.grant_id);
  });
}
