import { createHash } from 'node:crypto';
import type { App } from '../../src/app.js';
import { login } from './app.js';

export const CLIENT_ID = 'https://agente.example/oauth/cliente.json';
export const REDIRECT_URI = 'https://agente.example/volta';
export const VERIFIER = 'verificador-de-teste-com-mais-de-43-caracteres-0';

/** O que o cliente de teste publica. Os testes o entregam no lugar do download. */
export const CLIENT_DOCUMENT = {
  client_id: CLIENT_ID,
  client_name: 'Agente de teste',
  redirect_uris: [REDIRECT_URI, 'http://localhost/callback'],
  token_endpoint_auth_method: 'none',
};

export const resourceOf = (app: App, workspaceId: string) =>
  `${app.config.apiUrl}/mcp/workspaces/${workspaceId}`;

export const authorizeParams = (app: App, workspaceId: string) => ({
  response_type: 'code',
  client_id: CLIENT_ID,
  redirect_uri: REDIRECT_URI,
  state: 'estado-1',
  code_challenge: createHash('sha256').update(VERIFIER).digest('base64url'),
  code_challenge_method: 'S256',
  resource: resourceOf(app, workspaceId),
  scope: 'finance:read offline_access',
});

/** `GET /oauth/authorize`; `undefined` tira o parâmetro. */
export function getAuthorize(app: App, params: Record<string, string | undefined>) {
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(params)) {
    if (value !== undefined) query.set(name, value);
  }
  return app.inject({ url: `/oauth/authorize?${query.toString()}` });
}

/** Do pedido à resposta da pessoa: devolve o código. */
export async function authorizedCode(
  app: App,
  user: { id: string },
  workspaceId: string,
  overrides: Record<string, string> = {},
): Promise<string> {
  const res = await getAuthorize(app, { ...authorizeParams(app, workspaceId), ...overrides });
  const requestId = new URL(res.headers.location!).searchParams.get('request');
  const consent = await app.inject({
    method: 'POST',
    url: '/v1/oauth/consent',
    headers: await login(user),
    payload: { request_id: requestId, approve: true },
  });
  if (consent.statusCode !== 200) throw new Error(consent.body);
  const { redirect_to } = consent.json<{ redirect_to: string }>();
  return new URL(redirect_to).searchParams.get('code')!;
}
