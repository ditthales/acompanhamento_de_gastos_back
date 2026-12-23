// Backblaze (criação de bucket e chaves), S3 e Healthchecks de mentira para testar o backup (BE-143), com as mesmas restrições das credenciais de verdade:
// a chave `grava` só faz PUT e a chave `le` só lista e baixa. Não confere a assinatura.
//   node s3-mock.mjs <porta> <pasta>
import { createServer } from 'node:http';
import { mkdirSync, readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';

const [port, dir] = process.argv.slice(2);
const send = (res, status, body = '', headers = {}) => res.writeHead(status, headers).end(body);

createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const user = /Credential=(\w+)\//.exec(req.headers.authorization ?? '')?.[1];
  const [, bucket, ...rest] = decodeURIComponent(url.pathname).split('/');
  const key = rest.join('/');
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    const json = (body) =>
      send(res, 200, JSON.stringify(body), { 'Content-Type': 'application/json' });
    const text = Buffer.concat(chunks);
    if (url.pathname.startsWith('/ping')) {
      console.log(`${url.pathname} ${text}`);
      return send(res, 200);
    }
    if (url.pathname.endsWith('/b2_authorize_account')) {
      const ok =
        req.headers.authorization === `Basic ${Buffer.from('mestre:segredo').toString('base64')}`;
      if (!ok) return send(res, 401, '{"code":"unauthorized","message":"chave errada"}');
      const self = `http://127.0.0.1:${port}`;
      const storageApi = { apiUrl: self, s3ApiUrl: self };
      return json({ accountId: 'conta', authorizationToken: 't', apiInfo: { storageApi } });
    }
    if (url.pathname.startsWith('/b2api/')) {
      console.log(`${url.pathname} ${text}`);
      const body = JSON.parse(text);
      if (url.pathname.endsWith('/b2_create_bucket')) return json({ ...body, bucketId: 'b1' });
      const applicationKeyId = body.capabilities.includes('writeFiles') ? 'grava' : 'le';
      return json({ applicationKeyId, applicationKey: 'chave' });
    }
    console.log(`${user} ${req.method} ${url.pathname}${url.search}`);
    const file = path.join(dir, bucket, key);
    if (req.method === 'PUT' && user === 'grava' && key) {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, Buffer.concat(chunks));
      return send(res, 200, '', { ETag: '"x"' });
    }
    if (user !== 'le' || !['GET', 'HEAD'].includes(req.method)) return send(res, 403);
    if (!key) {
      const prefix = url.searchParams.get('prefix') ?? '';
      const folder = path.join(dir, bucket, prefix);
      const names = existsSync(folder) ? readdirSync(folder) : [];
      const items = names.map((name) => {
        const size = readFileSync(path.join(folder, name)).length;
        return `<Contents><Key>${prefix}${name}</Key><Size>${size}</Size><LastModified>2026-01-01T00:00:00.000Z</LastModified><ETag>"x"</ETag></Contents>`;
      });
      return send(
        res,
        200,
        `<ListBucketResult><IsTruncated>false</IsTruncated>${items.join('')}</ListBucketResult>`,
        {
          'Content-Type': 'application/xml',
        },
      );
    }
    if (!existsSync(file)) return send(res, 404);
    const body = readFileSync(file);
    const headers = {
      'Content-Length': body.length,
      'Last-Modified': 'Thu, 01 Jan 2026 00:00:00 GMT',
    };
    return send(res, 200, req.method === 'HEAD' ? '' : body, headers);
  });
}).listen(Number(port), '127.0.0.1');
