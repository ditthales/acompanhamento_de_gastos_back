/** Os serviços de envio dos navegadores: Chrome e Android, Safari, Firefox e Edge. */
const HOSTS = ['fcm.googleapis.com'];
const HOST_SUFFIXES = ['.push.apple.com', '.push.services.mozilla.com', '.notify.windows.com'];

export const ENDPOINT_MAX = 2048;

/**
 * `true` se é o endereço de um serviço de envio conhecido. A API manda pedidos para ele, então aceitar
 * qualquer um deixaria alguém alcançar a rede interna (SSRF).
 */
export function isPushEndpoint(value: string): boolean {
  if (value.length > ENDPOINT_MAX || !URL.canParse(value)) return false;
  const url = new URL(value);
  return (
    url.protocol === 'https:' &&
    // Recusa o que o navegador nunca manda, como `:443`, espaços e maiúsculas no domínio.
    url.href === value &&
    url.port === '' &&
    url.username === '' &&
    url.password === '' &&
    (HOSTS.includes(url.hostname) || HOST_SUFFIXES.some((s) => url.hostname.endsWith(s)))
  );
}
