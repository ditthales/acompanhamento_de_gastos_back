// Quem é o cliente: o `client_id` é a URL de um documento que o próprio cliente publica (Client ID
// Metadata Document). Não há cadastro de clientes.
import { z } from 'zod';
import { downloadJson } from './download.js';

export interface OAuthClient {
  id: string;
  /** Escrito pelo próprio cliente: mostrar sempre junto do domínio, que é o que se confere. */
  name: string;
  redirectUris: string[];
}

const LOOPBACK = ['localhost', '127.0.0.1', '[::1]'];

const parseUrl = (value: string) => (URL.canParse(value) ? new URL(value) : undefined);

/** `true` para uma URL `https` com caminho, sem credencial, porta, `#` nem `..`. */
export function isClientId(value: string): boolean {
  const url = parseUrl(value);
  return (
    url !== undefined &&
    url.protocol === 'https:' &&
    // A URL já normalizada tem que ser a mesma: sem `..`, porta padrão escrita nem maiúsculas no domínio.
    url.href === value &&
    url.port === '' &&
    url.username === '' &&
    url.password === '' &&
    !value.includes('#') &&
    url.pathname !== '/'
  );
}

/** Volta por `https`, ou por `http` para a própria máquina, como fazem os programas de terminal. */
function isRedirectUri(value: string): boolean {
  const url = parseUrl(value);
  if (!url || value.includes('#') || url.username !== '' || url.password !== '') return false;
  return url.protocol === 'https:' || isLoopback(url);
}

const isLoopback = (url: URL) => url.protocol === 'http:' && LOOPBACK.includes(url.hostname);

const ClientDocument = z.object({
  client_id: z.string(),
  client_name: z.string().optional(),
  redirect_uris: z.array(z.string()).min(1).max(50),
  token_endpoint_auth_method: z.literal('none').optional(),
});

/** Baixa e confere o documento do cliente. Lança se não der para confiar nele. */
export async function fetchClient(
  clientId: string,
  download: (url: URL) => Promise<unknown> = downloadJson,
): Promise<OAuthClient> {
  if (!isClientId(clientId)) throw new Error('client_id não é a URL de um documento');
  const doc = ClientDocument.parse(await download(new URL(clientId)));
  if (doc.client_id !== clientId) throw new Error('o documento é de outro client_id');
  // Sem caracteres de controle nem de direção de texto, que servem para disfarçar o nome.
  const name = (doc.client_name ?? '')
    .replace(/[\p{C}\s]+/gu, ' ')
    .trim()
    .slice(0, 60);
  return {
    id: clientId,
    name: name || new URL(clientId).hostname,
    redirectUris: doc.redirect_uris,
  };
}

/**
 * A volta pedida é uma das registradas, caractere por caractere. Só na própria máquina a porta pode
 * mudar: o programa de terminal abre uma livre a cada vez (RFC 8252, 7.3).
 */
export function allowsRedirect(client: OAuthClient, redirectUri: string): boolean {
  if (!isRedirectUri(redirectUri)) return false;
  if (client.redirectUris.includes(redirectUri)) return true;
  const wanted = withoutLoopbackPort(redirectUri);
  return (
    wanted !== undefined &&
    client.redirectUris.some((registered) => withoutLoopbackPort(registered) === wanted)
  );
}

function withoutLoopbackPort(value: string): string | undefined {
  const url = parseUrl(value);
  if (!url || !isLoopback(url)) return undefined;
  url.port = '';
  return url.href;
}
