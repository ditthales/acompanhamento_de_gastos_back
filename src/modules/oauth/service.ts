// Regras do OAuth (BE-165, BE-166). Só o fluxo de código com PKCE, para clientes públicos.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Config } from '../../config.js';
import { withAnonTx } from '../../db/tx.js';
import { notFound } from '../../lib/errors.js';
import { runInWorkspace } from '../../plugins/workspace.js';
import type { AgentScope } from '../agents/repository.js';
import { issueTokens, OAUTH_IDLE_DAYS, type IssuedTokens } from '../agents/oauth-tokens.js';
import {
  assertRoomForGrant,
  createOauthGrant,
  notifyGrant,
  revokeLeakedGrant,
} from '../agents/service.js';
import { allowsRedirect, fetchClient, type OAuthClient } from './client.js';
import { SUPPORTED_SCOPES, workspaceOfResource } from './metadata.js';
import {
  findRequest,
  insertCode,
  insertRequest,
  lockCode,
  markCodeUsed,
  takeRequest,
  type AuthorizationRequest,
} from './repository.js';
import type { ConsentInput, OAuthRequestBody } from './schemas.js';
import { getWorkspace } from '../workspaces/service.js';

const REQUEST_SECONDS = 10 * 60;
const CODE_SECONDS = 60;

/** S256 em base64url: sempre 43 caracteres. */
const CODE_CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
/** RFC 7636, 4.1. */
const CODE_VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
const MAX_PARAM = 2048;

const sha256 = (value: string) => createHash('sha256').update(value).digest();

/** O que fazer com o navegador depois de `GET /oauth/authorize`. */
export type AuthorizeOutcome = { redirect: string } | { problem: string };

/**
 * `GET /oauth/authorize`: confere o pedido, guarda por 10 minutos e manda a pessoa para a tela de
 * autorização do app.
 *
 * Enquanto o cliente e a volta não estão conferidos, um erro aparece aqui mesmo: mandar o navegador para
 * um endereço não conferido faria desta API um trampolim para qualquer site. Depois disso, o erro volta
 * para o cliente, como o OAuth pede.
 */
export async function authorize(
  config: Config,
  query: Record<string, unknown>,
  loadClient: (clientId: string) => Promise<OAuthClient> = fetchClient,
): Promise<AuthorizeOutcome> {
  // Parâmetro repetido chega como lista, e o OAuth não aceita: conta como ausente.
  const param = (name: string) => {
    const value = query[name];
    return typeof value === 'string' && value !== '' && value.length <= MAX_PARAM
      ? value
      : undefined;
  };

  const clientId = param('client_id');
  const redirectUri = param('redirect_uri');
  if (!clientId || !redirectUri) {
    return { problem: 'O pedido veio incompleto: falta dizer qual é o aplicativo ou a volta.' };
  }
  let client: OAuthClient;
  try {
    client = await loadClient(clientId);
  } catch {
    return { problem: 'Não foi possível confirmar qual aplicativo está pedindo acesso.' };
  }
  if (!allowsRedirect(client, redirectUri)) {
    return { problem: 'O endereço de volta não é um dos que o aplicativo registrou.' };
  }

  const state = param('state');
  const fail = (error: string, description: string): AuthorizeOutcome => ({
    redirect: callbackUrl(config, redirectUri, state, { error, error_description: description }),
  });
  if (!state) return fail('invalid_request', 'state is required');
  if (param('response_type') !== 'code') {
    return fail('unsupported_response_type', "response_type must be 'code'");
  }
  const challenge = param('code_challenge');
  if (!challenge || !CODE_CHALLENGE.test(challenge) || param('code_challenge_method') !== 'S256') {
    return fail('invalid_request', 'PKCE with code_challenge_method=S256 is required');
  }
  const resource = param('resource') ?? '';
  if (!workspaceOfResource(config, resource))
    return fail('invalid_target', 'resource must be the MCP endpoint URL');
  const scopes = grantedScopes(query.scope);
  if (scopes.length === 0) {
    return fail('invalid_scope', `supported scopes: ${SUPPORTED_SCOPES.join(' ')}`);
  }

  const id = await withAnonTx((tx) =>
    insertRequest(
      tx,
      {
        client_id: client.id,
        client_name: client.name,
        redirect_uri: redirectUri,
        state,
        code_challenge: challenge,
        resource,
        scopes,
      },
      REQUEST_SECONDS,
    ),
  );
  return { redirect: `${config.appUrl}/autorizar?request=${id}` };
}

/** Os escopos pedidos que existem; sem nenhum pedido, leitura. O token diz os que foram dados. */
function grantedScopes(requested: unknown): AgentScope[] {
  if (requested === undefined || requested === '') return ['finance:read'];
  const wanted = typeof requested === 'string' ? requested.split(' ') : [];
  return SUPPORTED_SCOPES.filter((scope) => wanted.includes(scope));
}

/** A volta ao cliente. `iss` diz de que servidor ela vem (RFC 9207). */
function callbackUrl(
  { apiUrl }: Config,
  redirectUri: string,
  state: string | undefined,
  params: Record<string, string>,
): string {
  const url = new URL(redirectUri);
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
  if (state !== undefined) url.searchParams.set('state', state);
  url.searchParams.set('iss', apiUrl);
  return url.href;
}

/** O pedido que ainda vale e o espaço dele. */
async function pendingRequest(config: Config, id: string) {
  const request = await withAnonTx((tx) => findRequest(tx, id));
  const workspaceId = request && workspaceOfResource(config, request.resource);
  if (!request || !workspaceId) throw notFound();
  return { request, workspaceId };
}

/** Só quem pode criar um token de agente no espaço (BE-162) pode autorizar um aplicativo. */
const asEditor = (userId: string, workspaceId: string) =>
  ({ userId, workspaceId, minRole: 'editor' }) as const;

/** `GET /v1/oauth/requests/{id}`: o que a tela mostra. */
export async function getRequest(
  config: Config,
  userId: string,
  id: string,
): Promise<OAuthRequestBody> {
  const { request, workspaceId } = await pendingRequest(config, id);
  return runInWorkspace(asEditor(userId, workspaceId), async ({ tx, ws }) => ({
    id: request.id,
    client_name: request.client_name,
    client_host: new URL(request.client_id).hostname,
    redirect_host: new URL(request.redirect_uri).hostname,
    workspace: { id: ws.id, name: (await getWorkspace(tx, ws)).name },
    scopes: request.scopes,
    idle_days: OAUTH_IDLE_DAYS,
    expires_at: request.expires_at.toISOString(),
  }));
}

/**
 * `POST /v1/oauth/consent`: a resposta da pessoa, uma por pedido. Autorizar devolve a volta com um código
 * de 60 segundos e avisa por e-mail, como na criação de um token. Recusar não exige acesso ao espaço: é o que resta a quem não tem.
 */
export async function answerRequest(
  config: Config,
  userId: string,
  { request_id: id, approve }: ConsentInput,
): Promise<{ redirect_to: string }> {
  const back = (request: AuthorizationRequest, params: Record<string, string>) => ({
    redirect_to: callbackUrl(config, request.redirect_uri, request.state, params),
  });
  if (!approve) {
    const request = await withAnonTx((tx) => takeRequest(tx, id));
    if (!request) throw notFound();
    return back(request, { error: 'access_denied' });
  }

  const { workspaceId } = await pendingRequest(config, id);
  return runInWorkspace(asEditor(userId, workspaceId), async ({ tx, ws }) => {
    await assertRoomForGrant(tx, ws.id, userId);
    const request = await takeRequest(tx, id);
    if (!request) throw notFound();
    const code = randomBytes(32).toString('base64url');
    await insertCode(tx, request, ws.id, userId, sha256(code), CODE_SECONDS);
    await notifyGrant(tx, config.appUrl, ws.id, userId, request.client_name);
    return back(request, { code });
  });
}

export interface CodeExchange {
  code: string;
  client_id: string;
  redirect_uri: string;
  code_verifier: string;
  resource: string;
}

/**
 * Troca um código por uma autorização em `agent_grants` e os primeiros tokens dela. `undefined` se ele não vale, sem dizer o motivo.
 *
 * Código usado de novo: alguém o copiou, e não dá para saber quem chegou primeiro. A autorização que ele
 * gerou é revogada.
 */
export async function redeemCode(
  config: Config,
  exchange: CodeExchange,
): Promise<IssuedTokens | undefined> {
  return withAnonTx(async (tx) => {
    const code = await lockCode(tx, sha256(exchange.code));
    if (!code) return undefined;
    if (code.used) {
      if (code.grant_id) await revokeLeakedGrant(tx, code.grant_id);
      return undefined;
    }
    if (
      code.expired ||
      code.client_id !== exchange.client_id ||
      code.redirect_uri !== exchange.redirect_uri ||
      code.workspace_id !== workspaceOfResource(config, exchange.resource) ||
      !verifiesChallenge(exchange.code_verifier, code.code_challenge)
    ) {
      return undefined;
    }
    const id = await createOauthGrant(tx, {
      workspaceId: code.workspace_id,
      userId: code.user_id,
      name: code.client_name,
      clientId: code.client_id,
      scopes: code.scopes,
    });
    await markCodeUsed(tx, code.id, id);
    return issueTokens(tx, { id, scopes: code.scopes });
  });
}

function verifiesChallenge(verifier: string, challenge: string): boolean {
  if (!CODE_VERIFIER.test(verifier)) return false;
  return timingSafeEqual(sha256(verifier), Buffer.from(challenge, 'base64url'));
}
