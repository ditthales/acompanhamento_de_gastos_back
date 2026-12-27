// Baixa um documento de um endereço escolhido por um desconhecido, sem deixar que ele alcance a rede
// interna (SSRF).
import { request } from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import { publicLookup } from '../../lib/public-lookup.js';

const TIMEOUT_MS = 5_000;
const MAX_BYTES = 64 * 1024;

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
