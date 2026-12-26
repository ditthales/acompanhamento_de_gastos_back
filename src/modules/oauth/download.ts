// Baixa um documento de um endereço escolhido por um desconhecido, sem deixar que ele alcance a rede
// interna (SSRF).
import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { request } from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';

const TIMEOUT_MS = 5_000;
const MAX_BYTES = 64 * 1024;

const blocked = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  blocked.addSubnet(network, prefix, 'ipv4');
}
// Só 2000::/3 é endereço público em IPv6. Dentro dele, os que embutem um IPv4 ou são de documentação.
for (const [network, prefix] of [
  ['2001::', 32],
  ['2001:db8::', 32],
  ['2002::', 16],
] as const) {
  blocked.addSubnet(network, prefix, 'ipv6');
}
const publicV6 = new BlockList();
publicV6.addSubnet('2000::', 3, 'ipv6');

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !blocked.check(address, 'ipv4');
  if (family === 6) return publicV6.check(address, 'ipv6') && !blocked.check(address, 'ipv6');
  return false;
}

/**
 * Resolve o nome e recusa se **qualquer** endereço for interno. A conexão usa o que saiu daqui, sem
 * resolver de novo: o nome não pode mudar de endereço entre a conferência e a conexão (DNS rebinding).
 */
export const publicLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { all: true }, (err, addresses: LookupAddress[]) => {
    if (err) return callback(err, '', 0);
    const first = addresses[0];
    if (!first || !addresses.every((a) => isPublicAddress(a.address))) {
      return callback(new Error('endereço não público'), '', 0);
    }
    if (options.all) return callback(null, addresses);
    callback(null, first.address, first.family);
  });
};

/**
 * O JSON de uma URL `https`, com até 64 KB e em até 5 s. Só aceita `200`: redirecionamento não é
 * seguido, porque levaria a um endereço que ninguém conferiu.
 *
 * `options` é para os testes, que servem o documento em `localhost`.
 */
export async function downloadJson(
  url: URL,
  options: { lookup?: LookupFunction; ca?: string } = {},
): Promise<unknown> {
  // Com um IP na URL, a conexão não passa pelo `lookup`.
  if (url.protocol !== 'https:' || isIP(url.hostname.replace(/^\[|\]$/g, ''))) {
    throw new Error('só https, com nome de domínio');
  }
  const body = await new Promise<string>((resolve, reject) => {
    const req = request(
      url,
      {
        lookup: options.lookup ?? publicLookup,
        ca: options.ca,
        agent: false,
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.destroy();
          return reject(new Error(`respondeu ${res.statusCode}`));
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_BYTES) return res.destroy(new Error('grande demais'));
          chunks.push(chunk);
        });
        res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    req.end();
  });
  return JSON.parse(body);
}
