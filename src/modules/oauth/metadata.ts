// Endereços e documentos de descoberta do OAuth (RFC 8414 e RFC 9728).
import type { Config } from '../../config.js';
import type { AgentScope } from '../agents/repository.js';

/** O que se pode autorizar hoje. `finance:write` fica para a BE-171. */
export const SUPPORTED_SCOPES: AgentScope[] = ['finance:read'];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type Urls = Pick<Config, 'apiUrl'>;

/** O endereço MCP de um espaço, que é também o "recurso" a que um token fica preso (RFC 8707). */
export const resourceUrl = ({ apiUrl }: Urls, workspaceId: string) =>
  `${apiUrl}/mcp/workspaces/${workspaceId}`;

/** O espaço de um `resource`, se ele for um endereço MCP desta API. */
export function workspaceOfResource(urls: Urls, resource: string): string | undefined {
  const prefix = resourceUrl(urls, '');
  if (!resource.startsWith(prefix)) return undefined;
  const id = resource.slice(prefix.length);
  return UUID.test(id) ? id : undefined;
}

/** `GET /.well-known/oauth-authorization-server`. */
export const authorizationServerMetadata = ({ apiUrl }: Urls) => ({
  issuer: apiUrl,
  authorization_endpoint: `${apiUrl}/oauth/authorize`,
  token_endpoint: `${apiUrl}/oauth/token`,
  revocation_endpoint: `${apiUrl}/oauth/revoke`,
  response_types_supported: ['code'],
  response_modes_supported: ['query'],
  grant_types_supported: ['authorization_code', 'refresh_token'],
  code_challenge_methods_supported: ['S256'],
  // Clientes públicos: quem prova que é o mesmo cliente é o PKCE.
  token_endpoint_auth_methods_supported: ['none'],
  revocation_endpoint_auth_methods_supported: ['none'],
  scopes_supported: [...SUPPORTED_SCOPES, 'offline_access'],
  client_id_metadata_document_supported: true,
  authorization_response_iss_parameter_supported: true,
});

/**
 * `GET /.well-known/oauth-protected-resource/mcp/workspaces/{id}`. Igual para qualquer id: não diz se o
 * espaço existe.
 */
export const protectedResourceMetadata = (urls: Urls, workspaceId: string) => ({
  resource: resourceUrl(urls, workspaceId),
  authorization_servers: [urls.apiUrl],
  scopes_supported: SUPPORTED_SCOPES,
  bearer_methods_supported: ['header'],
  resource_name: 'Tudo Acertado',
});

/** `WWW-Authenticate` do `401` de `/mcp`: por ele o cliente descobre como se autorizar. */
export function bearerChallenge(urls: Urls, workspaceId: string, invalidToken: boolean): string {
  return `Bearer ${[
    ...(invalidToken ? ['error="invalid_token"'] : []),
    // O id vem da URL: só entra no cabeçalho se for mesmo um UUID.
    ...(UUID.test(workspaceId)
      ? [
          `resource_metadata="${urls.apiUrl}/.well-known/oauth-protected-resource/mcp/workspaces/${workspaceId}"`,
        ]
      : []),
    `scope="${SUPPORTED_SCOPES.join(' ')}"`,
  ].join(', ')}`;
}
